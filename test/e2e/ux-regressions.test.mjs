import fs from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import assert from 'node:assert/strict';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { auditMobileLayout } from '../fixtures/mobile-layout-audit.mjs';

const publicRoot=fileURLToPath(new URL('../../public/',import.meta.url)).replace(/\/$/,'');
const out=await fs.mkdtemp(path.join(os.tmpdir(),'cweb-browser-regression-'));
const thread=(id,name)=>({id,name,cwd:`/fixture/workspaces/${id}`,createdAt:1700000000,updatedAt:1700000000,status:{type:'idle'},turns:[],ephemeral:false});
const threads=new Map([['one',thread('one','会话一')],['two',thread('two','会话二')]]);
const counters={forks:0,reverts:0,reviews:0,starts:0,steers:0,uploads:0,archives:0,restores:0,creates:0,externalAuthRefreshes:0};
let contextPolicy={enabled:false,thresholdTokens:200000};
const modelSettingsStore={scopes:{},threads:{}};
const externalQueues=new Map();
const openPages=new Set();
let failUpload=false,uploadDelay=30,turnDelay=30,queueDelay=0,partialReads=0,lastUploadWorkspace='';
let fixtureCatalogDelay=0;
let steerDelay=30,steerFailure=0;const steerRequests=[];
const historyRequests=[];const interruptRequests=[];const threadReadRequests=[];
const itemPageSnapshots=new Map();let itemPageSequence=0;
const fields={
  'thread/fork':['threadId','lastTurnId'], 'thread/revert':['threadId','beforeTurnId'], 'review/start':['threadId','target','delivery'],
  'thread/list':['limit','cursor','sortKey','sortDirection'], 'thread/read':['threadId','includeTurns'], 'thread/resume':['threadId','excludeTurns'],
  'thread/turns/list':['threadId','cursor','limit','sortDirection'], 'thread/items/list':['threadId','turnId','cursor','limit','sortDirection'],
  'turn/start':['threadId','input','clientUserMessageId','model','effort','summary'], 'turn/steer':['threadId','input','clientUserMessageId','expectedTurnId'],
  'turn/interrupt':['threadId','turnId'], 'thread/start':['cwd','model'], 'thread/name/set':['threadId','name'],
  'thread/archive':['threadId'], 'thread/unarchive':['threadId'], 'thread/delete':['threadId'],
  'model/list':[], 'account/read':[], 'account/rateLimits/read':[], 'account/usage/read':[], 'config/read':[], 'fs/createDirectory':['path'], 'fs/writeFile':['path','dataBase64'],
};
const methods={requests:Object.entries(fields).map(([method,parameterNames])=>({method,parameterNames,paramsSchema:{type:'object',properties:Object.fromEntries(parameterNames.map(key=>[key,{}]))}})),notifications:[],serverRequests:[],serverNotifications:[]};
const collection={id:'c-demo',name:'测试集合',status:'active',location:'remote',available:true,path:'/fixture/collections/c-demo',projectsPath:'/fixture/collections/c-demo/projects',projects:[{id:'p-demo',name:'workspace',path:'/fixture/collections/c-demo/projects/workspace'}]};
const server=http.createServer(async(req,res)=>{try{
  const url=new URL(req.url,'http://fixture');const target=path.join(publicRoot,url.pathname==='/'?'index.html':decodeURIComponent(url.pathname));
  if(!target.startsWith(publicRoot+path.sep))throw Error('path');
  const bytes=await fs.readFile(target);res.setHeader('content-type',target.endsWith('.js')?'text/javascript':target.endsWith('.css')?'text/css':target.endsWith('.png')?'image/png':target.endsWith('.svg')?'image/svg+xml':target.endsWith('.ico')?'image/x-icon':'text/html');res.end(bytes);
}catch{res.statusCode=404;res.end('not found');}});
await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));const base=`http://127.0.0.1:${server.address().port}`;
const browser=await chromium.launch({executablePath:process.env.CWEB_CHROMIUM_PATH||undefined,args:['--no-sandbox']});
const errors=[];let page;
const delay=ms=>new Promise(resolve=>setTimeout(resolve,ms));
const waitSelected=id=>page.waitForFunction(id=>{const s=window.__cwebAppBridge?.getState();return s?.currentThread?.id===id&&!s.composerSelectionPending},id,{timeout:15000});
async function broadcastFixtureEvent(type,payload){
  const at=Date.now();
  for(const target of [...openPages]){
    if(target.isClosed())openPages.delete(target);
    else await target.evaluate(({type,payload,at})=>{for(const es of window.__fixtureEvents||[])if(!es.closed)es.onmessage?.({data:JSON.stringify({type,payload,at})})},{type,payload,at}).catch(()=>{});
  }
}
async function emit(method,params){
  if(method==='thread/tokenUsage/updated'){
    const t=threads.get(params.threadId);
    if(t&&params.tokenUsage?.modelContextWindow){
      const key=params.tokenUsage.engine==='agy'?'agy':'codex';
      t.tokenUsageByEngine={...(t.tokenUsageByEngine||{}),[key]:params.tokenUsage};
      if(key==='agy')t.agyTokenUsage=params.tokenUsage;
      t.tokenUsage=params.tokenUsage;
    }
  }
  if(method==='turn/completed'){
    const t=threads.get(params.threadId);
    const turn=t?.turns.find(v=>v.id===params.turn?.id);
    if(turn)turn.status=params.turn.status;
    t&&(t.status={type:t.turns.some(turn=>turn.status==='inProgress')?'active':'idle'});
  }
  await broadcastFixtureEvent('notification',{method,params});
  if(method==='turn/completed'&&params.turn?.status==='completed'){
    const t=threads.get(params.threadId),q=externalQueues.get(params.threadId)||[];
    if(t&&q.length&&!t.turns.some(v=>v.status==='inProgress')){
      const next=q.shift();externalQueues.set(params.threadId,q);
      await broadcastFixtureEvent('externalQueueChanged',{threadId:params.threadId,queue:q,reason:'dispatched',dispatchedId:next.id,clientUserMessageId:next.clientUserMessageId});
      counters.starts++;
      const id=/^(agy|dsh)\//.test(String(next.model||''))?`turn-ext-${counters.starts}`:`turn-${counters.starts}`;
      const newTurn={id,status:'inProgress',clientUserMessageId:next.clientUserMessageId,items:[{id:`user-${id}`,type:'userMessage',content:next.input},{id:`answer-${id}`,type:'agentMessage',text:'Fixture answer'}]};
      t.turns.push(newTurn);t.status={type:'active'};t.updatedAt=Math.floor(Date.now()/1000);
      if(next.model){t.model=next.model;modelSettingsStore.threads[t.id]={model:next.model,effort:next.effort||'',updatedAt:Date.now()}}
      await broadcastFixtureEvent('notification',{method:'turn/started',params:{threadId:params.threadId,turnId:id,turn:{...newTurn,items:[]},model:next.model,effort:next.effort}});
      await broadcastFixtureEvent('notification',{method:'item/started',params:{threadId:params.threadId,turnId:id,item:newTurn.items[0]}});
    }
  }else if(method==='turn/completed'&&params.turn?.status&&params.turn.status!=='completed'){
    const t=threads.get(params.threadId),q=externalQueues.get(params.threadId)||[];
    if(t&&q.length&&!t.turns.some(v=>v.status==='inProgress')){
      await broadcastFixtureEvent('externalQueueChanged',{threadId:params.threadId,queue:q,reason:'paused'});
    }
  }
}
async function newContext(viewport={width:1440,height:900},{clockOffset=0,webWriteEnabled=true,extraModels=[],lastThread='one',mobileEmulation=false}={}){
  const context=await browser.newContext({viewport,locale:'zh-CN',hasTouch:true,colorScheme:'dark',isMobile:mobileEmulation,deviceScaleFactor:mobileEmulation?2:1});
  if(clockOffset)await context.addInitScript(offset=>{const original=Date.now.bind(Date);Date.now=()=>original()+offset},clockOffset);
  await context.addInitScript(initialLastThread=>{
    localStorage.setItem('cweb_lang','zh');localStorage.setItem('cweb_theme','dark');
    if(initialLastThread!==null&&initialLastThread!=='')localStorage.setItem('cweb_last_thread',initialLastThread);
    window.__fixtureEvents=[];window.__toastHistory=[];
    document.addEventListener('DOMContentLoaded',()=>{new MutationObserver(records=>{for(const record of records)for(const node of record.addedNodes)window.__toastHistory.push(node.textContent)}).observe(document.getElementById('toastRegion'),{childList:true});});
    window.EventSource=class{static CLOSED=2;constructor(url){this.url=url;this.closed=false;this.readyState=0;window.__fixtureEvents.push(this);setTimeout(()=>{if(!this.closed){this.readyState=1;this.onmessage?.({data:JSON.stringify({type:'connected',payload:{codexReady:true,runtimeBootId:'fixture-boot',runtimeStartedAt:1700000000000,pendingServerRequests:[],activePlans:[]}})})}},50)}close(){this.closed=true;this.readyState=2}addEventListener(){}removeEventListener(){}};
  },lastThread);
  const p=await context.newPage();openPages.add(p);p.on('close',()=>openPages.delete(p));p.on('pageerror',error=>errors.push(error.message));
  const enrichFixtureThread=row=>{
    if(!row)return row;
    const saved=modelSettingsStore.threads[row.id];
    const effectiveModel=saved?.model||row.model||'';
    const byEngine=row.tokenUsageByEngine||{};
    const effectiveTokenUsage=effectiveModel.startsWith('dsh/')?undefined:(effectiveModel.startsWith('agy/')?byEngine.agy:(byEngine.codex||row.tokenUsage));
    return{
      ...row,
      ...(saved?.model?{model:saved.model,...(saved.effort?{reasoningEffort:saved.effort}:{})}:{}),
      tokenUsage:effectiveTokenUsage,
      externalQueue:externalQueues.get(row.id)||[],
      ...((externalQueues.get(row.id)||[]).length?{queuedCount:(externalQueues.get(row.id)||[]).length}:{}),
    };
  };
  await p.route('**/api/**',async route=>{
    const request=route.request(),url=new URL(request.url());let payload;try{payload=request.postDataJSON()}catch{}
    let body={},status=200;
    if(url.pathname==='/api/session')body={authenticated:true,authRequired:false};
    else if(url.pathname==='/api/context-settings'){if(request.method()==='PUT')contextPolicy={...payload};body={...contextPolicy};}
    else if(url.pathname==='/api/model-settings'){
      const defaultScope=url.searchParams.get('collection')?`collection:${url.searchParams.get('collection')}`:'default';
      if(request.method()==='PUT'||request.method()==='POST'){
        const scopeKey=payload?.scopeKey===null?'':(payload?.scopeKey||defaultScope);
        const threadId=String(payload?.threadId||'');
        const entry={model:String(payload?.model||''),effort:String(payload?.effort||'').toLowerCase(),updatedAt:Date.now()};
        if(scopeKey)modelSettingsStore.scopes[scopeKey]=entry;
        if(threadId){modelSettingsStore.threads[threadId]=entry;const targetThread=threads.get(threadId);if(targetThread){targetThread.model=entry.model;if(entry.effort)targetThread.reasoningEffort=entry.effort}}
        body={scopeKey:scopeKey||null,threadId:threadId||null,settings:entry,scopes:{...modelSettingsStore.scopes},threads:{...modelSettingsStore.threads}};
        setTimeout(()=>{void broadcastFixtureEvent('modelSettingsChanged',{scopeKey:scopeKey||null,threadId:threadId||null,settings:entry,scopes:{...modelSettingsStore.scopes}})},5);
      }else{
        body={scopeKey:defaultScope,settings:modelSettingsStore.scopes[defaultScope]||null,scopes:{...modelSettingsStore.scopes},threads:{...modelSettingsStore.threads}};
      }
    }
    else if(url.pathname==='/api/external-queue'){
      if(queueDelay&&request.method()==='POST')await delay(queueDelay);
      const tid=String(url.searchParams.get('threadId')||payload?.threadId||'');
      const cur=[...(externalQueues.get(tid)||[])];
      if(request.method()==='POST'&&payload?.action==='dispatch'){
        const targetThread=threads.get(tid);
        const itemId=String(payload?.id||'');
        const idx=itemId?cur.findIndex(x=>x.id===itemId||x.clientUserMessageId===itemId):0;
        const activeTurn=targetThread?.turns?.find(v=>v.status==='inProgress');
        if(!targetThread||idx<0){
          body={ok:true,dispatched:false,threadId:tid,queue:cur};
        }else if(activeTurn){
          const [next]=cur.splice(idx,1);
          externalQueues.set(tid,cur);
          const steerUserItem={id:`${activeTurn.id}:steer-user-${Date.now()}`,type:'userMessage',clientUserMessageId:next.clientUserMessageId,content:next.input};
          activeTurn.items.push(steerUserItem);
          body={ok:true,dispatched:true,steered:true,turnId:activeTurn.id,threadId:tid,entry:next,queue:cur};
          setTimeout(()=>{
            void broadcastFixtureEvent('externalQueueChanged',{threadId:tid,queue:cur,reason:'dispatched',dispatchedId:next.id,clientUserMessageId:next.clientUserMessageId,steered:true,turnId:activeTurn.id});
            void broadcastFixtureEvent('notification',{method:'item/started',params:{threadId:tid,turnId:activeTurn.id,item:steerUserItem}});
            void broadcastFixtureEvent('notification',{method:'item/completed',params:{threadId:tid,turnId:activeTurn.id,item:steerUserItem}});
          },5);
        }else{
          const [next]=cur.splice(idx,1);
          externalQueues.set(tid,cur);
          counters.starts++;
          const id=/^(agy|dsh)\//.test(String(next.model||''))?`turn-ext-${counters.starts}`:`turn-${counters.starts}`;
          const newTurn={id,status:'inProgress',clientUserMessageId:next.clientUserMessageId,items:[{id:`user-${id}`,type:'userMessage',content:next.input},{id:`answer-${id}`,type:'agentMessage',text:'Dispatched from paused queue'}]};
          targetThread.turns.push(newTurn);targetThread.status={type:'active'};targetThread.updatedAt=Math.floor(Date.now()/1000);
          if(next.model){targetThread.model=next.model;modelSettingsStore.threads[targetThread.id]={model:next.model,effort:next.effort||'',updatedAt:Date.now()}}
          body={ok:true,dispatched:true,steered:false,turnId:id,threadId:tid,entry:next,queue:cur};
          setTimeout(()=>{
            void broadcastFixtureEvent('externalQueueChanged',{threadId:tid,queue:cur,reason:'dispatched',dispatchedId:next.id,clientUserMessageId:next.clientUserMessageId});
            void broadcastFixtureEvent('notification',{method:'turn/started',params:{threadId:tid,turnId:id,turn:{...newTurn,items:[]},model:next.model,effort:next.effort}});
            void broadcastFixtureEvent('notification',{method:'item/started',params:{threadId:tid,turnId:id,item:newTurn.items[0]}});
          },5);
        }
      }else if(request.method()==='POST'){
        const entry={id:String(payload?.clientUserMessageId||`q-${Date.now()}`),clientUserMessageId:String(payload?.clientUserMessageId||`q-${Date.now()}`),text:String(payload?.text||''),input:payload?.input||[],attachmentsCount:Number(payload?.attachmentsCount||0),model:String(payload?.model||''),effort:String(payload?.effort||''),summary:payload?.summary,queuedAt:Date.now()};
        cur.push(entry);externalQueues.set(tid,cur);
        body={ok:true,threadId:tid,entry,queue:cur};
        setTimeout(()=>{void broadcastFixtureEvent('externalQueueChanged',{threadId:tid,queue:cur,reason:'enqueued',entry})},5);
      }else if(request.method()==='DELETE'){
        const itemId=String(url.searchParams.get('id')||payload?.id||'');
        const next=itemId?cur.filter(x=>x.id!==itemId):[];
        const removed=itemId?cur.filter(x=>x.id===itemId):cur;
        externalQueues.set(tid,next);
        body={ok:true,threadId:tid,removed,queue:next};
        setTimeout(()=>{void broadcastFixtureEvent('externalQueueChanged',{threadId:tid,queue:next,reason:'cancelled'})},5);
      }else{
        body={threadId:tid,queue:cur};
      }
    }
    else if(url.pathname==='/api/external-auth'){
      if(url.searchParams.get('refresh')==='1')counters.externalAuthRefreshes++;
      const resetMs=1794070800000;
      body={
        codex:{authenticated:true,email:'fixture@example.invalid',planType:'pro'},
        agy:{installed:true,authenticated:true,email:'dev@example.invalid'},
        models:extraModels,
        usage:{
          at:Date.now(),
          agy:{
            engine:'agy',label:'Google Antigravity',installed:true,authenticated:true,email:'dev@example.invalid',stale:false,at:Date.now(),
            windows:[
              {key:'primary',group:'gemini',groupLabel:'Gemini',usedPercent:12,remainingPercent:88,windowDurationMins:300,resetsAt:resetMs},
              {key:'secondary',group:'gemini',groupLabel:'Gemini',usedPercent:4,remainingPercent:96,windowDurationMins:10080,resetsAt:resetMs},
              {key:'claude-primary',group:'claude',groupLabel:'Claude',groupDescription:'Claude Opus, Claude Sonnet, GPT-OSS',usedPercent:36,remainingPercent:64,windowDurationMins:300,resetsAt:resetMs},
            ],
          },
        },
        capabilities:{agy:{mcp:[]},dsh:{mcp:[]}},
      };
    }
    else if(url.pathname==='/api/meta')body={app:'codex-app-server-web',version:'fixture',status:'ready',workspace:'/fixture/workspaces',runtime:{bootId:'fixture-boot',startedAt:1700000000000},access:{profile:'full'},control:{webWriteEnabled,autonomousMode:false},schema:{version:'fixture',codexVersion:'fixture',clientRequests:Object.keys(fields).length,schemaDigest:'fixture-schema-digest'},capabilities:{experimentalApi:false,mcpAppsHost:false,fileUploads:{supported:true,sizeLimit:50*1024*1024,maxConcurrent:4}},collection:url.searchParams.has('collection')?collection:null};
    else if(url.pathname==='/api/methods')body=methods;
    else if(url.pathname==='/api/control')body={control:{webWriteEnabled,autonomousMode:false}};
    else if(url.pathname==='/api/collections'){
      if(partialReads>0){partialReads--;status=503;body={message:'Collection catalog is still loading'};}
      else body={root:'/fixture/collections',location:'local',partial:false,capabilities:{supported:true,mode:'unified-local'},locations:[{id:'local',root:'/fixture/collections',available:true}],collections:[{...collection,location:'local',available:true,threadIds:[]}]};
    }
    else if(url.pathname==='/api/conversation-settings')body={root:'/fixture/conversations'};
    else if(url.pathname==='/api/conversations'&&request.method()==='POST'){counters.creates++;const id=`new-${counters.creates}`;const t=thread(id,'新会话');if(payload?.params?.model){t.model=payload.params.model;modelSettingsStore.threads[id]={model:payload.params.model,effort:'',updatedAt:Date.now()}}threads.set(id,t);body={result:{thread:enrichFixtureThread(t)},conversation:{id,cwd:t.cwd,title:t.name}};}
    else if(url.pathname==='/api/attachments'){
      counters.uploads++;lastUploadWorkspace=decodeURIComponent(request.headers()['x-cweb-workspace']||'');await delay(uploadDelay);
      if(failUpload){failUpload=false;status=503;body={message:'Fixture upload failed'};}
      else body={attachment:{path:'/fixture/upload-'+counters.uploads+'.txt',bytes:32}};
    }
    else if(url.pathname==='/api/rpc'){
      const method=payload?.method,params=payload?.params||{},t=threads.get(params.threadId);
      if(['model/list','thread/list'].includes(method)&&fixtureCatalogDelay)await delay(fixtureCatalogDelay);
      if(method==='model/list')body={result:{data:[{id:'fixture-model',model:'fixture-model',displayName:'Fixture model',isDefault:true,supportedReasoningEfforts:[{reasoningEffort:'high',description:'high'}],defaultReasoningEffort:'high'},...extraModels]}};
      else if(method==='thread/list')body={result:{data:[...threads.values()].filter(t=>Boolean(t.archived)===Boolean(params.archived)).map(t=>enrichFixtureThread(t.fixtureOmitListedTurns?{...t,turns:[]}:t))}};
      else if(method==='thread/read'||method==='thread/resume'){threadReadRequests.push({method,...params});if(method==='thread/resume'&&t?.fixtureRequireLightResume){assert.equal(params.excludeTurns,true,'cold long thread must resume without history');await delay(1200);}if(t?.fixtureReadDelay)await delay(t.fixtureReadDelay);if(String(params.threadId).startsWith('fork-'))await delay(1100);if(t)t.fixtureReadCompletedAt=Date.now();const baseThread=t?.fixturePaged&&params.includeTurns===false?{...t,turns:[]}:t||thread(params.threadId||'one','会话');body={result:{thread:enrichFixtureThread(baseThread)}};if(t?.fixtureReadFailure){status=t.fixtureReadFailure;body={error:'fixture',message:'History unavailable'}}}
      else if(method==='thread/turns/list'){
        if(t?.fixtureOmitListedTurns&&params.limit===1){t.fixtureTimingPageReads=(t.fixtureTimingPageReads||0)+1;assert.equal(params.itemsView,'summary');assert.equal(params.sortDirection,'desc')}
        if(t?.fixturePageDelay){t.fixturePageStartedAt=Date.now();await delay(t.fixturePageDelay)}
        const rows=[...(t?.turns||[])].reverse().map(turn=>t?.fixturePaged?{...turn,itemsView:params.itemsView,items:params.itemsView==='summary'?turn.items.filter(item=>(item.type==='userMessage'||item.type==='agentMessage'||item.type==='contextCompaction')&&(!t.fixtureHideInput||item.type!=='userMessage')&&(!t.fixtureHideAnswer||item.type!=='agentMessage')):[]}:turn);
        const offset=t?.fixtureStrictPaging?Number(params.cursor||0):0,limit=t?.fixtureStrictPaging?Number(params.limit||10):rows.length;
        if(t?.fixtureStrictPaging)historyRequests.push({method,...params});
        body={result:{data:rows.slice(offset,offset+limit),nextCursor:offset+limit<rows.length?String(offset+limit):null}};
      }
      else if(method==='thread/items/list'){
        historyRequests.push({...params,fixtureCollection:url.searchParams.get('collection')});let items=[...(t?.turns.find(turn=>turn.id===params.turnId)?.items||[])];if(t?.fixtureHideInput)items=items.filter(item=>item.type!=='userMessage');
        if(t?.fixtureItemDelay)await delay(t.fixtureItemDelay);
        if(t?.fixtureItemFailure&&(!t.fixtureFailAfterPage||params.cursor)){status=t.fixtureItemFailure;if(!t.fixtureItemFailuresRemaining||!--t.fixtureItemFailuresRemaining)t.fixtureItemFailure=0;body={message:'Fixture history read failed'};}
        else if(t?.fixturePaged){if(params.sortDirection==='desc')items.reverse();const parts=String(params.cursor||'').split(':'),snapshot=params.cursor&&itemPageSnapshots.get(parts[0])||{id:String(++itemPageSequence),items},offset=Number(parts[1])||0,next=offset+(params.limit||32);itemPageSnapshots.set(snapshot.id,snapshot);body={result:{data:snapshot.items.slice(offset,next),nextCursor:next<snapshot.items.length?snapshot.id+':'+next:null}};if(!body.result.nextCursor)itemPageSnapshots.delete(snapshot.id);}
        else body={result:{data:items,nextCursor:null}};
      }
      else if(method==='config/read')body={result:{config:{model:'fixture-model',model_reasoning_effort:'high'}}};
      else if(method==='account/read')body={result:{account:{type:'chatgpt',email:'fixture@example.invalid',planType:'pro'},requiresOpenaiAuth:false}};
      else if(method==='account/rateLimits/read')body={result:{rateLimits:{limitId:'codex',limitName:'codex',planType:'pro',primary:{usedPercent:3,windowDurationMins:300,resetsAt:1794070800},secondary:{usedPercent:18,windowDurationMins:10080,resetsAt:1794502800}},rateLimitsByLimitId:null}};
      else if(method==='account/usage/read')body={result:{summary:{lifetimeTokens:34_464_864_043,peakDailyTokens:3_041_523_522,currentStreakDays:30},dailyUsageBuckets:[{startDate:'2026-11-03',tokens:1_379_282_830},{startDate:'2026-11-04',tokens:2_166_865_542},{startDate:'2026-11-05',tokens:2_349_279_759},{startDate:'2026-11-06',tokens:60_104_033}]}};
      else if(method==='turn/start'){
        assert.equal(params.summary,await p.evaluate(()=>localStorage.getItem('cweb_show_reasoning_v1')!=='false')?'auto':undefined,'request summaries through the official field when enabled');
        counters.starts++;const id=/^(agy|dsh)\//.test(String(params.model||''))?`turn-ext-${counters.starts}`:`turn-${counters.starts}`;await delay(turnDelay);
        const turn={id,status:'inProgress',clientUserMessageId:params.clientUserMessageId||payload.clientRequestId,items:[{id:`user-${id}`,type:'userMessage',content:params.input},{id:`answer-${id}`,type:'agentMessage',text:'Fixture answer'}]};
        if(t){t.turns.push(turn);t.status={type:'active'};t.updatedAt=Math.floor(Date.now()/1000);if(params.model){t.model=params.model;modelSettingsStore.threads[t.id]={model:params.model,effort:params.effort||'',updatedAt:Date.now()}}}
        body={result:{turn:{...turn,status:'inProgress'}}};
      }else if(method==='turn/steer'){
        counters.steers++;steerRequests.push({...params,clientRequestId:payload.clientRequestId});await delay(steerDelay);
        if(steerFailure){status=steerFailure;steerFailure=0;body={message:'Fixture steering rejected'};}
        else body={result:{turnId:params.expectedTurnId}};
      }
      else if(method==='turn/interrupt'){interruptRequests.push({...params});body={result:{}};}
      else if(method==='thread/fork'){counters.forks++;const fork={...t,id:'fork-'+counters.forks,name:'分支会话',turns:params.lastTurnId?t.turns.slice(0,t.turns.findIndex(v=>v.id===params.lastTurnId)+1):[...t.turns]};threads.set(fork.id,fork);body={result:{thread:fork}};}
      else if(method==='thread/revert'){counters.reverts++;const index=t.turns.findIndex(v=>v.id===params.beforeTurnId);assert.ok(index>=0);t.turns=t.turns.slice(0,index);body={result:{thread:t}};}
      else if(method==='review/start'){counters.reviews++;assert.equal(params.delivery,'inline');assert.equal(params.target.type,'uncommittedChanges');const turn={id:'review-'+counters.reviews,status:'inProgress',items:[{id:'review-entry',type:'enteredReviewMode',review:'Fixture review'}]};t.turns.push(turn);t.status={type:'active'};body={result:{turn,reviewThreadId:t.id}};}
      else if(method==='thread/name/set'){if(t)t.name=params.name;body={result:{}};}
      else if(method==='thread/archive'){counters.archives++;if(t)t.archived=true;body={result:{}};}
      else if(method==='thread/unarchive'){counters.restores++;if(t)t.archived=false;body={result:{}};}
      else if(method==='thread/delete'){threads.delete(params.threadId);body={result:{}};}
      else body={result:{}};
    }
    await route.fulfill({status,contentType:'application/json',headers:{date:new Date().toUTCString()},body:JSON.stringify(body)});
  });
  return{context,page:p};
}
try{
  await auditMobileLayout({newContext,threads,thread,base,emit,out,setPage:p=>{page=p}});
  if(!process.env.CWEB_MOBILE_AUDIT_ONLY){
  {
    const older=thread('recency-old','Older external'),newer=thread('recency-new','Recent native'),pinned=thread('recency-pin','Pinned');
    older.updatedAt=1700000100;newer.updatedAt=1700000200000;pinned.updatedAt=1700000000;pinned.pinned=true;pinned.pinnedAt=1700000000000;
    for(const row of [older,newer,pinned])threads.set(row.id,row);
    const fixture=await newContext(undefined,{lastThread:newer.id,clockOffset:3600000});page=fixture.page;
    await page.goto(base,{waitUntil:'domcontentloaded'});await waitSelected(newer.id);
    const ids=()=>page.locator('#threadList .thread').evaluateAll(nodes=>nodes.map(n=>n.dataset.threadId).filter(id=>id.startsWith('recency-')));
    assert.deepEqual(await ids(),[pinned.id,newer.id,older.id]);
    await emit('item/started',{threadId:older.id,turnId:'recency-turn',item:{id:'recency-answer',type:'agentMessage',text:''}});
    await page.waitForFunction(()=>[...document.querySelectorAll('#threadList .thread')].filter(n=>n.dataset.threadId.startsWith('recency-'))[1]?.dataset.threadId==='recency-old');
    assert.equal(await page.evaluate(()=>window.__cwebAppBridge.getState().currentThread.id),newer.id,'reordering never navigates');
    // A background list refresh with stale metadata must not undo observed activity.
    await page.locator('#refreshThreads').click();await delay(200);
    await emit('thread/tokenUsage/updated',{threadId:newer.id,tokenUsage:{last:{inputTokens:1}}});
    await emit('thread/status/changed',{threadId:newer.id,status:{type:'active'}});await delay(1200);
    assert.deepEqual(await ids(),[pinned.id,older.id,newer.id]);
    await emit('turn/completed',{threadId:older.id,turn:{id:'old-terminal',status:'completed',completedAt:1700000001}});await delay(1200);
    assert.deepEqual(await ids(),[pinned.id,older.id,newer.id],'late old events never rewind recency');
    older.updatedAt=Math.floor(Date.now()/1000);await page.reload({waitUntil:'domcontentloaded'});await waitSelected(newer.id);
    assert.deepEqual(await ids(),[pinned.id,older.id,newer.id]);
    await fixture.context.close();for(const row of [older,newer,pinned])threads.delete(row.id);
    console.log('PASS sidebar recency: pin priority, normalized dates, background live reorder, stale refresh, heartbeat exclusion and reload');
  }
  {
    const t=thread('harness-background','Harness background');t.model='custom/fixture/model';t.status={type:'active'};
    t.turns=[{id:'bg-turn',status:'inProgress',startedAt:Math.floor(Date.now()/1000),progress:{kind:'background',children:2,jobs:1,goal:true,round:1,maxRounds:12},items:[]}];
    threads.set(t.id,t);const fixture=await newContext({width:390,height:844},{lastThread:t.id});page=fixture.page;
    await page.goto(base,{waitUntil:'domcontentloaded'});await waitSelected(t.id);
    await page.waitForFunction(()=>document.querySelector('#statusLine').textContent.includes('2 个子任务运行中'));
    assert.equal(await page.locator('#interrupt').isVisible(),true);
    await page.reload({waitUntil:'domcontentloaded'});await waitSelected(t.id);
    await page.waitForFunction(()=>document.querySelector('#statusLine').textContent.includes('自主目标 1/12'));
    await emit('turn/progress',{threadId:t.id,turnId:'bg-turn',progress:{kind:'background',children:0,jobs:1,goal:false}});
    await page.waitForFunction(()=>document.querySelector('#statusLine').textContent==='1 个后台任务运行中');
    await emit('turn/completed',{threadId:t.id,turn:{...t.turns[0],status:'completed',progress:null}});
    await page.locator('#interrupt').waitFor({state:'hidden'});
    assert.equal((await page.locator('#statusLine').innerText()).includes('后台任务'),false);
    await fixture.context.close();threads.delete(t.id);
    console.log('PASS Harness background: native counts, reload, live updates, Stop and terminal clearing');
  }
  {
    // Live output can arrive before a slow history read. Its existing DOM block
    // must land after older turns when the authoritative page finally arrives.
    for(const viewport of [{width:1440,height:900},{width:390,height:844}]){
      const t=thread('live-before-history','实时与历史竞速');t.fixturePaged=true;t.fixtureReadDelay=650;t.status={type:'active'};
      t.turns=['old','middle','live'].map((id,index)=>({id:`race-${id}`,startedAt:1700000000+index,status:id==='live'?'inProgress':'completed',items:[{id:`race-answer-${id}`,type:'agentMessage',text:`Response ${id}`}]}));
      threads.set(t.id,t);
      const fixture=await newContext(viewport,{lastThread:'one'});page=fixture.page;
      await page.goto(base,{waitUntil:'domcontentloaded'});await waitSelected('one');
      await page.locator(`.thread[data-thread-id="${t.id}"] .thread-row-copy`).evaluate(node=>node.click());
      await emit('turn/started',{threadId:t.id,turn:{id:'race-live',status:'inProgress',startedAt:1700000002,items:[]}});
      await emit('item/started',{threadId:t.id,turnId:'race-live',item:t.turns[2].items[0]});
      await page.locator('[data-turn-id="race-live"]').waitFor();
      await waitSelected(t.id);
      assert.deepEqual(await page.locator('#timeline > .turn-block').evaluateAll(nodes=>nodes.map(n=>n.dataset.turnId)),['race-old','race-middle','race-live']);
      assert.equal(await page.locator('#timeline > .history-loading').count(),0,'loading chrome must end with the authoritative page');
      assert.equal(await page.evaluate(()=>Boolean(window.__cwebAppBridge.getState().currentThread.cwebHistoryPending)),false);
      await fixture.context.close();threads.delete(t.id);
    }
    console.log('PASS desktop/mobile: early live output keeps history chronological and clears loading');
  }
  {
    // The remembered conversation must not wait for the sidebar/model catalog.
    const t=thread('fast-restored','恢复速度');t.fixturePaged=true;t.turns=[{id:'fast-turn',status:'completed',items:[{id:'fast-answer',type:'agentMessage',text:'History before catalog'}]}];threads.set(t.id,t);
    fixtureCatalogDelay=2500;
    const fixture=await newContext({width:390,height:844},{lastThread:t.id});page=fixture.page;
    await page.goto(base,{waitUntil:'domcontentloaded'});
    await page.locator('[data-item-id="fast-answer"]').waitFor({timeout:2000});
    assert.equal(await page.evaluate(()=>window.__cwebAppBridge.getState().runtimeSettingsLoading),true);
    assert.equal(await page.locator('#send').isDisabled(),true,'reading is ready before model settings; sending remains safely gated');
    await page.waitForFunction(()=>!window.__cwebAppBridge.getState().runtimeSettingsLoading);
    fixtureCatalogDelay=0;await fixture.context.close();threads.delete(t.id);
    console.log('PASS startup: remembered history renders independently of delayed models/sidebar, composer waits for settings');
  }
  {
    const ids=['speed-a','speed-b','speed-c'];
    for(const id of ids){const t=thread(id,id);t.fixturePaged=true;t.fixtureReadDelay=650;t.fixturePageDelay=650;t.turns=[{id:id+'-turn',status:'completed',items:[{id:id+'-answer',type:'agentMessage',text:id+' cached answer'}]}];threads.set(id,t)}
    const fixture=await newContext();page=fixture.page;await page.goto(base,{waitUntil:'domcontentloaded'});await waitSelected('one');
    for(const id of ids){await page.locator(`.thread[data-thread-id="${id}"] .thread-row-copy`).click();await waitSelected(id);assert.ok(threads.get(id).fixturePageStartedAt<threads.get(id).fixtureReadCompletedAt,'metadata and summary start concurrently')}
    threads.get(ids[0]).fixtureReadDelay=2500;threads.get(ids[0]).fixturePageDelay=2500;
    await page.locator(`.thread[data-thread-id="${ids[0]}"] .thread-row-copy`).click();
    await page.locator(`[data-item-id="${ids[0]}-answer"]`).waitFor({timeout:600});
    assert.equal(await page.evaluate(()=>Boolean(window.__cwebAppBridge.getState().composerSelectionPending)),false,'cached page is immediately usable during background refresh');
    await fixture.context.close();for(const id of ids)threads.delete(id);
    console.log('PASS switching: native metadata/page parallelism and immediate three-conversation cache restore');
  }
  {
    // Native turns opened in a new browser must expose Stop without acquiring
    // steering ownership. Rapid A -> B -> A must retain A's pager and draft.
    for(const viewport of [{width:1440,height:900},{width:390,height:844}]){
      const a=thread('audit-a','审计 A'),b=thread('audit-b','审计 B');
      a.status={type:'active'};a.fixturePaged=true;a.turns=[{id:'native-a',status:'inProgress',items:[{id:'audit-answer',type:'agentMessage',text:'Active native work'}]}];
      b.fixtureReadDelay=600;b.fixturePaged=true;b.turns=[];
      threads.set(a.id,a);threads.set(b.id,b);
      const fixture=await newContext(viewport,{lastThread:a.id});page=fixture.page;
      await page.goto(base,{waitUntil:'domcontentloaded'});await waitSelected(a.id);
      await page.locator('#interrupt').waitFor({state:'visible'});
      assert.equal(await page.evaluate(()=>window.__cwebAppBridge.getState().activeTurnId),null);
      const before=interruptRequests.length;await page.locator('#interrupt').click();
      await page.waitForFunction(()=>!window.__cwebAppBridge.getState().interruptPending);
      assert.deepEqual(interruptRequests[before],{threadId:a.id,turnId:'native-a'});
      await page.locator('#prompt').fill('A draft remains A');
      // DOM click avoids the mobile sidebar closing between rapid taps.
      await page.locator('.thread[data-thread-id="audit-b"] .thread-row-copy').evaluate(node=>node.click());
      await delay(80);
      const selecting=await page.evaluate(()=>{const s=window.__cwebAppBridge.getState();return {id:s.currentThread?.id,pending:s.composerSelectionPending,sendDisabled:document.querySelector('#send').disabled}});
      assert.equal(selecting.id,b.id,'select the destination immediately, before its history arrives');
      assert.equal(selecting.pending,b.id);assert.equal(selecting.sendDisabled,true);
      await emit('item/completed',{threadId:a.id,turnId:'native-a',item:{id:'late-a',type:'agentMessage',text:'Late output from A'}});
      assert.equal(await page.evaluate(()=>window.__cwebAppBridge.getState().currentThread?.id),b.id,'old live events cannot reclaim selection');
      await page.locator('.thread[data-thread-id="audit-a"] .thread-row-copy').evaluate(node=>node.click());
      await waitSelected(a.id);await delay(900);
      const snapshot=await page.evaluate(()=>{const s=window.__cwebAppBridge.getState();return {id:s.currentThread.id,pager:s.historyPager?.threadId,pending:s.composerSelectionPending}});
      assert.equal(snapshot.id,a.id);assert.equal(snapshot.pager,a.id);assert.ok(!snapshot.pending);
      assert.equal(await page.locator('#prompt').inputValue(),'A draft remains A');
      await emit('turn/completed',{threadId:a.id,turn:{id:'native-a',status:'completed'}});
      await page.locator('#interrupt').waitFor({state:'hidden'});
      b.fixtureReadDelay=0;b.fixtureReadFailure=400;
      await page.evaluate(id=>window.__cwebAppBridge.getState().threadCache.delete(id),b.id);
      await page.locator('.thread[data-thread-id="audit-b"] .thread-row-copy').evaluate(node=>node.click());
      await page.locator('[data-history-retry="1"]').waitFor();
      assert.equal(await page.evaluate(()=>window.__cwebAppBridge.getState().currentThread.id),b.id);
      assert.equal(await page.locator('#send').isDisabled(),true,'failed history cannot be treated as an empty idle conversation');
      await page.locator('#prompt').fill('B draft while reconnecting');b.fixtureReadFailure=0;
      await page.locator('[data-history-retry="1"]').click();await waitSelected(b.id);
      // Selection metadata can settle before the final write-control render.
      await page.waitForFunction(()=>!document.getElementById('send').disabled);
      assert.equal(await page.locator('#send').isDisabled(),false);assert.equal(await page.locator('#prompt').inputValue(),'B draft while reconnecting');
      await fixture.context.close();threads.delete(a.id);threads.delete(b.id);
    }
    console.log('PASS desktop/mobile native Stop, ownership, rapid selection, pager and draft isolation');
  }
  {
    const extraModels=[
      {id:'agy/test',model:'agy/test',displayName:'Antigravity test',supportedReasoningEfforts:[{reasoningEffort:'high'}],defaultReasoningEffort:'high'},
      {id:'dsh/test',model:'dsh/test',displayName:'Harness Test',supportedReasoningEfforts:[{reasoningEffort:'high'}],defaultReasoningEffort:'high'},
    ];
    threads.get('two').model='fixture-model';
    modelSettingsStore.threads.two={model:'fixture-model',effort:'high',updatedAt:Date.now()};
    const fixture=await newContext({width:390,height:844},{extraModels});page=fixture.page;
    const device2=await newContext({width:1280,height:800},{extraModels});
    const colDevice=await newContext({width:1280,height:800},{extraModels,lastThread:''});
    await page.goto(base,{waitUntil:'domcontentloaded'});await waitSelected('one');
    await device2.page.goto(base,{waitUntil:'domcontentloaded'});
    await device2.page.waitForFunction(()=>{const s=window.__cwebAppBridge?.getState();return s?.currentThread?.id==='one'&&!s.composerSelectionPending});
    await colDevice.page.goto(base+'/?collection=c-demo',{waitUntil:'domcontentloaded'});
    await colDevice.page.waitForFunction(()=>!document.getElementById('modelSelect').disabled);
    // Normal startup expands legacy links inline. Set an explicit embedded
    // scope after bootstrap to exercise collection-specific model settings.
    await colDevice.page.evaluate(()=>history.replaceState({},'', '?collection=c-demo'));
    async function assertModelPresentation(p){
      await p.waitForFunction(()=>{
        const select=document.getElementById('modelSelect'),option=select.selectedOptions[0];
        return option?.value&&document.getElementById('selectedModelLabel').textContent===option.textContent&&document.getElementById('prompt').placeholder.includes(option.dataset.cleanTitle);
      });
    }
    await assertModelPresentation(page);


    await page.locator('#modelSelect').selectOption('agy/test');
    assert.equal(await page.evaluate(()=>localStorage.getItem('cweb_external_model_settings_v1')),null,'model choice persists on server rather than browser-only localStorage');
    await device2.page.waitForFunction(()=>document.getElementById('modelSelect').value==='agy/test',null,{timeout:10000});
    await assertModelPresentation(device2.page);await assertModelPresentation(colDevice.page);
    assert.equal(await colDevice.page.locator('#modelSelect').inputValue(),'fixture-model','collection scope stays independent of main workspace');
    await colDevice.page.locator('#modelSelect').selectOption('dsh/test');
    await delay(150);
    assert.equal(await page.locator('#modelSelect').inputValue(),'agy/test','changing collection model never overwrites main workspace');

    // Follow thread (跟随会话): opening thread 'two' switches to its model ('fixture-model'); Home uses workspace default ('agy/test')
    await page.locator('#menuToggle').click();await page.locator('.thread[data-thread-id="two"] .thread-row-copy').click();await waitSelected('two');
    assert.equal(await page.locator('#modelSelect').inputValue(),'fixture-model','selecting an existing thread follows its last-used model');
    await assertModelPresentation(page);
    await page.locator('#menuToggle').click();await page.locator('#homeButton').click();
    await page.waitForFunction(()=>window.__cwebAppBridge?.getState()?.homeView===true);
    assert.equal(await page.locator('#modelSelect').inputValue(),'agy/test','returning Home restores the workspace default model');
    await assertModelPresentation(page);

    await page.reload({waitUntil:'domcontentloaded'});await waitSelected('one');
    await page.waitForFunction(()=>document.getElementById('modelSelect').value==='agy/test');
    await assertModelPresentation(page);
    await page.locator('#langToggle').evaluate(n=>n.click());
    await assertModelPresentation(page);
    assert.match(await page.locator('#prompt').getAttribute('placeholder'),/^Message /);
    await page.locator('#modelSelect').selectOption('fixture-model');
    delete modelSettingsStore.scopes.default;delete modelSettingsStore.scopes['collection:c-demo'];
    delete modelSettingsStore.threads.one;delete modelSettingsStore.threads.two;
    delete threads.get('one').model;delete threads.get('two').model;
    await colDevice.context.close();await device2.context.close();await fixture.context.close();
    console.log('PASS server-synced model selection (cross-device live SSE, main vs collection isolation, and follow-thread)');
  }
  {
    const t=thread('cold-send','冷会话首次发送');t.fixturePaged=true;t.historyMode='paginated';t.fixtureRequireLightResume=true;threads.set(t.id,t);
    const fixture=await newContext(undefined,{lastThread:t.id});page=fixture.page;
    await page.goto(base,{waitUntil:'domcontentloaded'});await waitSelected(t.id);
    await page.locator('#modelSelect').selectOption('fixture-model');
    const before=counters.starts;
    await page.locator('#prompt').fill('Submit this once');await page.locator('#send').click();
    await page.waitForFunction(()=>document.getElementById('deliveryStatus').textContent==='准备发送…');
    assert.equal(counters.starts,before,'cold-thread preparation has not submitted the model request');
    await page.waitForFunction(()=>Boolean(window.__cwebAppBridge.getState().activeTurnId));
    assert.equal(counters.starts,before+1,'the first click must submit exactly once');
    assert.ok(threadReadRequests.some(row=>row.method==='thread/resume'&&row.threadId===t.id&&row.excludeTurns));
    const turn=t.turns.at(-1);
    await emit('turn/progress',{threadId:t.id,turnId:turn.id,progress:{kind:'model-wait',startedAt:Date.now()}});
    await page.waitForFunction(()=>document.getElementById('statusLine').textContent.includes('本地模型处理中，等待输出'));
    await emit('turn/progress',{threadId:'other-thread',turnId:'other-turn',progress:null});
    assert.ok((await page.locator('#statusLine').textContent()).includes('本地模型处理中，等待输出'),'another thread cannot clear local waiting');
    await emit('turn/progress',{threadId:t.id,turnId:turn.id,progress:{kind:'retry',code:'RATE_LIMIT',retry:2,maxRetries:3,retryAt:Date.now()+2000}});
    await page.waitForFunction(()=>document.getElementById('statusLine').textContent.includes('上游限流'));
    await emit('turn/progress',{threadId:t.id,turnId:turn.id,progress:null});
    await page.waitForFunction(()=>!document.getElementById('statusLine').textContent.includes('上游限流'));
    await emit('turn/progress',{threadId:t.id,turnId:turn.id,progress:{kind:'model-wait',startedAt:Date.now()}});
    await page.waitForFunction(()=>document.getElementById('statusLine').textContent.includes('本地模型处理中，等待输出'));
    await emit('turn/completed',{threadId:t.id,turn:{id:turn.id,status:'completed',items:[]}});
    await page.waitForFunction(()=>!document.getElementById('statusLine').textContent.includes('等待输出'));
    await fixture.context.close();threads.delete(t.id);counters.starts=before;
    console.log('PASS cold first send: lightweight resume, one submit, visible native retry and clear');
  }
  {
    const model='custom/colab/colab-flash';
    const t=thread('gpu-starting','本地模型启动中');t.model=model;threads.set(t.id,t);
    const fixture=await newContext(undefined,{lastThread:t.id,extraModels:[{id:model,model,displayName:'Colab Flash',supportedReasoningEfforts:[{reasoningEffort:'low'}],defaultReasoningEffort:'low'}]});page=fixture.page;
    let gpuReady=false;
    await page.route('**/api/colab-usage*',route=>route.fulfill({contentType:'application/json',body:JSON.stringify({ready:gpuReady,ctxSize:gpuReady?32768:null,state:gpuReady?'running':'booting',mode:'flash'})}));
    await page.goto(base,{waitUntil:'domcontentloaded'});await waitSelected(t.id);
    await page.locator('#modelSelect').selectOption(model);
    const before=counters.starts;
    await page.locator('#prompt').fill('GPU ready test draft');await page.locator('#send').click();
    await page.waitForFunction(()=>window.__toastHistory.some(text=>text.includes('草稿已保留')));
    assert.equal(counters.starts,before,'cold GPU must not receive a turn');
    assert.equal(await page.locator('#prompt').inputValue(),'GPU ready test draft');
    assert.equal(await page.evaluate(()=>window.__cwebAppBridge.getState().pendingSubmission),null);
    gpuReady=true;await page.locator('#send').click();
    await page.waitForFunction(()=>Boolean(window.__cwebAppBridge.getState().activeTurnId));
    assert.equal(counters.starts,before+1,'ready GPU receives exactly one request');
    await emit('turn/completed',{threadId:t.id,turn:{id:t.turns.at(-1).id,status:'completed',items:[]}});
    await fixture.context.close();threads.delete(t.id);counters.starts=before;
    console.log('PASS cold GPU: draft retained, no false running state, one send after readiness');
  }
  {
    const t=thread('late-final','结束后延迟落盘的回复');t.fixturePaged=true;t.historyMode='paginated';t.status={type:'active'};
    const turn={id:'late-final-turn',status:'inProgress',startedAt:Math.floor(Date.now()/1000),items:[{id:'late-user',type:'userMessage',content:[{type:'text',text:'wait for the answer'}]},{id:'late-progress',type:'agentMessage',phase:'commentary',text:'Earlier progress'}]};
    t.turns=[turn];threads.set(t.id,t);
    const fixture=await newContext(undefined,{lastThread:t.id});page=fixture.page;
    await page.goto(base,{waitUntil:'domcontentloaded'});await waitSelected(t.id);
    await emit('turn/completed',{threadId:t.id,turn:{id:turn.id,status:'completed',items:[]}});
    const readsBefore=threadReadRequests.filter(row=>row.threadId===t.id).length;
    await delay(3400);
    turn.items.push({id:'late-real-answer',type:'agentMessage',phase:'final_answer',text:'Delayed durable final answer'});
    await page.locator('[data-item-id="late-real-answer"]').waitFor({timeout:12000});
    assert.equal(threadReadRequests.filter(row=>row.threadId===t.id).length,readsBefore,'terminal recovery must not reload full thread metadata/history');
    assert.ok(historyRequests.some(row=>row.threadId===t.id&&row.turnId===turn.id&&row.sortDirection==='desc'&&row.limit<=32));
    assert.equal(await page.locator('[data-item-id="late-user"]').count(),1);
    await fixture.context.close();threads.delete(t.id);
    console.log('PASS late final: targeted tail read recovers after initial reads, no refresh or unrelated history');
  }
  {
    const t=thread('stale-old-running','旧轮次漏终态');t.fixturePaged=true;t.fixtureStrictPaging=true;t.historyMode='paginated';t.status={type:'active'};
    const old={id:'stale-old-turn',status:'inProgress',items:[{id:'stale-old-answer',type:'agentMessage',phase:'commentary',text:'Old progress'}]};
    t.turns=[old,...Array.from({length:8},(_,i)=>({id:'newer-done-'+i,status:'completed',items:[]}))];threads.set(t.id,t);
    const fixture=await newContext(undefined,{lastThread:t.id});page=fixture.page;
    await page.goto(base,{waitUntil:'domcontentloaded'});await waitSelected(t.id);
    await page.locator('[data-turn-id="stale-old-turn"] .turn-header-state.active').waitFor();
    old.status='interrupted';t.status={type:'idle'};
    // Deliberately omit turn/completed while leaving SSE healthy.
    await page.locator('[data-turn-id="stale-old-turn"] .turn-header-state.interrupted').waitFor({timeout:30000});
    assert.equal(await page.locator('[data-turn-id="stale-old-turn"] .turn-header-state').textContent(),'已中断');
    assert.ok(historyRequests.some(r=>r.method==='thread/turns/list'&&r.threadId===t.id&&r.cursor==='6'),'must walk past the latest six turns');
    assert.equal(await page.locator('[data-turn-id="newer-done-7"] .turn-header-state.active').count(),0);
    await fixture.context.close();threads.delete(t.id);
    console.log('PASS old running turn: missing terminal recovered by pagination without refresh');
  }
  {
    const t=thread('missing-reply','最新回复恢复回归');t.fixturePaged=true;t.fixtureHideAnswer=true;t.historyMode='paginated';
    t.turns=[{id:'missing-reply-turn',status:'completed',items:[{id:'missing-reply-user',type:'userMessage',content:[{type:'text',text:'ok'}]},{id:'missing-reply-answer',type:'agentMessage',phase:'final_answer',text:'好。'}]}];threads.set(t.id,t);
    const fixture=await newContext({width:390,height:844});page=fixture.page;
    await page.goto(base,{waitUntil:'domcontentloaded'});await waitSelected('one');await page.locator('#menuToggle').click();await page.locator('.thread[data-thread-id="missing-reply"] .thread-row-copy').click();await waitSelected(t.id);
    await page.locator('[data-item-id="missing-reply-answer"]').waitFor({timeout:15000});
    assert.equal(await page.locator('[data-item-id="missing-reply-answer"] .message-body').textContent(),'好。');
    assert.ok(historyRequests.some(r=>r.threadId===t.id&&r.turnId==='missing-reply-turn'),'quick view restores the missing reply without a click');
    await fixture.context.close();threads.delete(t.id);
    console.log('PASS quick history: missing final reply loads automatically on mobile');
  }
  {
    const prompt='复制测试：中文🙂\n\n保留段落',answer='原始 **Markdown**\n\n```js\n  console.log("one");\n```\n\n```txt\nsecond block\n```';
    const t=thread('clipboard','文字复制回归'),turn={id:'clipboard-turn',status:'completed',itemsView:'full',items:[{id:'copy-user',type:'userMessage',content:[{type:'text',text:prompt}]},{id:'copy-hidden',type:'commandExecution',command:'never copy hidden tool output',status:'completed',aggregatedOutput:'hidden work output'},{id:'copy-answer',type:'agentMessage',text:answer}]};
    t.fixturePaged=true;t.historyMode='paginated';t.turns=[turn];threads.set(t.id,t);const fixture=await newContext(undefined,{webWriteEnabled:false});page=fixture.page;
    await fixture.context.grantPermissions(['clipboard-read','clipboard-write']);await page.goto(base,{waitUntil:'domcontentloaded'});await waitSelected('one');await page.locator('.thread[data-thread-id="clipboard"] .thread-row-copy').click();await waitSelected(t.id);
    const block=page.locator('[data-turn-id="clipboard-turn"]'),copy=block.locator('[data-item-id="copy-answer"] .message-copy'),read=()=>page.evaluate(()=>navigator.clipboard.readText());
    await copy.click();assert.equal(await read(),answer,'copy the original Markdown, never labels or button text');
    await block.locator('[data-item-id="copy-user"] .message-copy').click();assert.equal(await read(),prompt);
    for(const [index,text]of ['  console.log("one");\n','second block\n'].entries()){
      const code=block.locator('.code-block').nth(index);await code.locator('summary').click();await code.locator('.copy-code').click();assert.equal(await read(),text,'each code button copies its own block, not a dead regex match');assert.equal(await code.evaluate(node=>node.open),true);
    }
    await emit('item/agentMessage/delta',{threadId:t.id,turnId:turn.id,itemId:'copy-answer',delta:'\n流式追加'});await copy.click();assert.equal(await read(),answer+'\n流式追加','copy reads the latest streaming text');
    await page.evaluate(()=>{window.__nativeClipboard=navigator.clipboard;window.__originalCopy=document.execCommand.bind(document);window.__legacyCopies=0;document.execCommand=(...args)=>{window.__legacyCopies++;return window.__originalCopy(...args)};Object.defineProperty(navigator,'clipboard',{configurable:true,value:undefined});});
    await copy.click();assert.equal(await page.evaluate(()=>window.__nativeClipboard.readText()),answer+'\n流式追加');assert.equal(await page.locator('textarea[aria-hidden="true"]').count(),0);
    assert.equal(await page.locator('#conversationActions,#reloadThread,#compactThread,#homeButtonTop').count(),0,'redundant header actions are removed');
    await page.evaluate(()=>Object.defineProperty(navigator,'clipboard',{configurable:true,value:{writeText:async()=>{throw Error('NotAllowedError')}}}));await copy.click();assert.equal(await page.evaluate(()=>window.__nativeClipboard.readText()),answer+'\n流式追加','denied native API uses the same working legacy fallback');
    await page.evaluate(()=>{document.execCommand=()=>false});await copy.click();await page.locator('.toast.error').filter({hasText:'复制失败'}).waitFor();assert.equal(await copy.getAttribute('aria-busy'),null);assert.equal(await page.locator('textarea[aria-hidden="true"]').count(),0);
    while(await page.locator('.toast-close').count())await page.locator('.toast-close').first().click();
    await page.setViewportSize({width:390,height:844});await copy.scrollIntoViewIfNeeded();await delay(150);assert.ok((await copy.boundingBox()).height>=44);assert.equal(await page.locator('.toast').count(),0,'copy success does not pile up toast overlays');await page.screenshot({path:path.join(out,'clipboard-phone.png')});
    console.log('PASS clipboard: exact messages/Markdown, multiple code blocks, live deltas, read-only message copy, real native and legacy clipboard, denied APIs, focus cleanup and phone touch targets');
    await fixture.context.close();threads.delete(t.id);
  }
  {
    const user={id:'tail-user',type:'userMessage',content:[{type:'text',text:'Finish this long task'}]},commentary={id:'tail-commentary',type:'agentMessage',phase:'commentary',text:'Earlier progress must stay above the answer'},final={id:'tail-final',type:'agentMessage',phase:'final_answer',text:'The actual final answer'};
    const t=thread('tail-order','长任务末页排序回归'),turn={id:'tail-order-turn',status:'inProgress',itemsView:'full',items:[user,commentary,...Array.from({length:80},(_,i)=>({id:'tail-work-'+i,type:'commandExecution',command:'fixture '+i,status:'completed'})),final]};
    t.fixturePaged=true;t.historyMode='paginated';t.status={type:'active'};t.turns=[turn];threads.set(t.id,t);const fixture=await newContext();page=fixture.page;
    await page.goto(base,{waitUntil:'domcontentloaded'});await waitSelected('one');await page.locator('.thread[data-thread-id="tail-order"] .thread-row-copy').click();await waitSelected(t.id);await page.waitForFunction(()=>window.__cwebAppBridge.getState().historyItemsInFlight.size===0);
    const block=page.locator('[data-turn-id="tail-order-turn"]'),order=()=>block.locator(':scope > .message.item').evaluateAll(nodes=>nodes.map(node=>node.dataset.itemId));
    assert.deepEqual(await order(),['tail-user','tail-commentary','tail-final'],'a bounded work preview must not move old commentary after the answer');
    await emit('turn/completed',{threadId:t.id,turn:{id:turn.id,status:'completed',itemsView:'notLoaded',items:[]}});await delay(1500);
    assert.deepEqual(await order(),['tail-user','tail-commentary','tail-final'],'completion and quiet resync preserve chronological messages');
    await page.reload({waitUntil:'domcontentloaded'});await waitSelected('one');await page.locator('.thread[data-thread-id="tail-order"] .thread-row-copy').click();await waitSelected(t.id);
    assert.deepEqual(await order(),['tail-user','tail-commentary','tail-final'],'reload must agree with the live completion');
    await page.screenshot({path:path.join(out,'final-tail-order.png')});console.log('PASS final chronology: old commentary stays before the final answer through partial preview, completion, resync and reload');
    await fixture.context.close();threads.delete(t.id);
  }
  {
    const t=thread('remote-details','远程详情断点回归'),turn={id:'remote-details-turn',status:'completed',itemsView:'full',items:[{id:'remote-input',type:'userMessage',content:[{type:'text',text:'Remote input'}]},...Array.from({length:20},(_,i)=>({id:'remote-work-'+i,type:'commandExecution',command:'fixture '+i,status:'completed',aggregatedOutput:'fixture output'})),{id:'remote-final',type:'agentMessage',text:'Remote final'}]};
    t.fixturePaged=true;t.historyMode='paginated';t.turns=[turn];threads.set(t.id,t);const fixture=await newContext();page=fixture.page;
    await page.goto(base,{waitUntil:'domcontentloaded'});await waitSelected('one');
    await page.evaluate(()=>history.replaceState({},'', '?collection=c-demo'));
    await page.locator('.thread[data-thread-id="remote-details"] .thread-row-copy').click();await waitSelected(t.id);
    t.fixtureItemFailure=503;t.fixtureItemFailuresRemaining=3;t.fixtureFailAfterPage=true;
    const block=page.locator('[data-turn-id="remote-details-turn"]'),load=block.locator('.history-items-load'),before=historyRequests.length;
    await block.locator('.history-items-toggle').click();
    assert.equal(before,historyRequests.length,'opening the disclosure does not request work');
    await load.click();await page.waitForFunction(()=>!window.__cwebAppBridge.getState().historyItemsInFlight.size);
    assert.equal(await load.textContent(),'继续加载');assert.match(await block.locator('.history-items-label').textContent(),/已保留 8 项/);assert.equal(await page.locator('.toast.error').filter({hasText:'发送失败:'}).count(),0);
    const failed=historyRequests.slice(before);assert.deepEqual(failed.map(r=>r.limit),[8,8,2,1]);assert.ok(failed.every(r=>r.fixtureCollection==='c-demo'));
    await load.click();await block.locator('.history-items-placeholder').waitFor({state:'detached',timeout:15000});
    const all=historyRequests.slice(before);assert.equal(all.filter(r=>!r.cursor).length,1,'retry resumes the failed cursor instead of downloading the first page again');
    const ids=await page.evaluate(()=>window.__cwebAppBridge.getState().currentThread.turns[0].items.map(i=>i.id));assert.deepEqual(ids,turn.items.map(i=>i.id));assert.equal(new Set(ids).size,22);
    assert.equal(await block.locator('[data-item-id="remote-input"]').count(),1);assert.equal(await block.locator('[data-item-id="remote-final"]').count(),1);
    assert.equal(await block.locator('.work-group[open]').count(),0,'resumed full loading keeps work collapsed by default');await block.locator('.work-group-summary').click();await block.locator('.activity-card').first().waitFor();assert.equal(await block.locator('.activity-card:visible').count(),20);
    await page.screenshot({path:path.join(out,'remote-details-resumed.png')});
    console.log('PASS remote collection details: smaller pages, bounded read-only retry, checkpoint resume, accurate error labels and exact native order');
    await fixture.context.close();threads.delete(t.id);
  }
  {
    const t=thread('active-details','进行中详情与完成同步回归'),turn={id:'active-details-turn',status:'inProgress',itemsView:'full',startedAt:Math.floor(Date.now()/1000)-120,items:[{id:'details-user',type:'userMessage',content:[{type:'text',text:'Keep the original input visible'}]},...Array.from({length:96},(_,i)=>({id:'details-work-'+i,type:'commandExecution',command:'fixture '+i,status:'completed',aggregatedOutput:'fixture output'})),{id:'details-commentary',type:'agentMessage',text:'Work in progress'}]};
    t.fixturePaged=true;t.historyMode='paginated';t.status={type:'active'};t.turns=[turn];threads.set(t.id,t);const fixture=await newContext();page=fixture.page;
    await page.goto(base,{waitUntil:'domcontentloaded'});await waitSelected('one');
    await page.evaluate(marker=>localStorage.setItem('cweb_local_turn_v1',JSON.stringify(marker)),{threadId:t.id,turnId:turn.id});
    await page.locator('.thread[data-thread-id="active-details"] .thread-row-copy').click();await waitSelected(t.id);await page.waitForFunction(()=>window.__cwebAppBridge.getState().historyItemsInFlight.size===0);
    const block=page.locator('[data-turn-id="active-details-turn"]'),load=block.locator('.history-items-load');assert.equal(await load.isEnabled(),true,'running local turns must allow read-only full detail loading');
    t.fixtureItemFailure=400;await block.locator('.history-items-toggle').click();await load.click();await page.waitForFunction(()=>window.__cwebAppBridge.getState().historyItemsInFlight.size===0);await block.locator('.history-items-heading').filter({hasText:'工作记录加载中断'}).waitFor();assert.equal(await page.locator('.toast.error').count(),0);assert.equal(await load.isEnabled(),true,'failed reads release their visible loading state');assert.equal(await load.textContent(),'继续加载');assert.equal(await page.locator('.toast.error').filter({hasText:'发送失败:'}).count(),0);
    t.fixtureItemDelay=120;const resumedBefore=historyRequests.length,firstPage=page.waitForResponse(response=>{try{const envelope=response.request().postDataJSON();return envelope?.method==='thread/items/list'&&envelope.params.threadId===t.id}catch{return false}});await load.click();await firstPage;
    const added={id:'details-live-work',type:'commandExecution',command:'live fixture',status:'completed',aggregatedOutput:'live output'};turn.items.push(added);await emit('item/completed',{threadId:t.id,turnId:turn.id,item:added});
    await page.evaluate(async()=>{for(const es of window.__fixtureEvents)if(!es.closed)await es.onmessage?.({data:JSON.stringify({type:'connected',payload:{codexReady:true,runtimeBootId:'fixture-boot',pendingServerRequests:[],activePlans:[]}})})});
    await page.waitForFunction(()=>{const s=window.__cwebAppBridge.getState(),t=s.currentThread?.turns?.[0];return s.historyItemsInFlight.size===0&&t?.items.some(item=>item.id==='details-work-0')&&t.items.some(item=>item.id==='details-live-work')},{},{timeout:15000});
    assert.equal(await page.locator('#statusLine').textContent(),'运行中');assert.equal(await block.locator('[data-item-id="details-user"]').count(),1);
    const retained=await page.evaluate(()=>{const s=window.__cwebAppBridge.getState(),t=s.currentThread.turns[0];return{ids:t.items.map(item=>item.id),itemsView:t.itemsView,cached:s.historyTurnItemsCache.has(`${s.currentThread.id}:${t.id}`),live:t.items.find(item=>item.id==='details-live-work')}});
    assert.deepEqual(retained.ids,turn.items.map(item=>item.id));assert.equal(new Set(retained.ids).size,99);assert.equal(retained.live.aggregatedOutput,added.aggregatedOutput);
    assert.equal(retained.itemsView,'full','snapshot EOF completes the explicit load even when SSE changed its cache version');assert.equal(retained.cached,false,'complete UI coverage does not authorize caching an outdated snapshot');
    const groups=block.locator('.work-group');assert.equal(await groups.count(),2);assert.equal(await block.locator('.work-group[open]').count(),0,'full loading fills data without opening historical or live work groups');
    assert.equal(await load.count(),0,'successful EOF loading never asks the user to load the same history a second time');
    assert.equal(historyRequests.slice(resumedBefore).filter(r=>r.threadId===t.id&&r.turnId===turn.id).length,3,'one resumed action finishes the three remaining fixed-snapshot pages without restarting at the live tail');
    await groups.first().locator('.work-group-summary').click();await groups.first().locator('.activity-card').first().waitFor();await groups.last().locator('.work-group-summary').click();await block.locator('[data-item-id="details-live-work"]').waitFor();assert.equal(await block.locator('.item[data-item-id]').count(),99);await groups.last().locator('.work-group-summary').click();
    console.log('PASS active details: failure retry, live/reconnect preservation, exact 99-item one-click EOF merge, default collapse, manual expansion and bounded snapshot paging');
    const final={id:'details-final',type:'agentMessage',text:'Persisted final answer without a live item event'};turn.items.push(final);
    await emit('turn/completed',{threadId:t.id,turn:{id:turn.id,status:'completed',itemsView:'notLoaded',items:[],durationMs:42000}});
    assert.equal(await block.locator('[data-item-id="details-user"]').count(),1,'completion must never erase the already loaded input');
    await block.locator('[data-item-id="details-final"]').waitFor({timeout:15000});assert.equal(await block.locator('[data-item-id="details-final"] .message-body').textContent(),final.text);assert.equal(await page.locator('#statusLine').textContent(),'就绪');
    const settled=await block.locator(':scope > .message.item').evaluateAll(nodes=>nodes.map(node=>node.dataset.itemId));assert.equal(settled[0],'details-user');assert.equal(settled.at(-1),'details-final');
    assert.equal(await groups.first().evaluate(el=>el.open),true,'completion reconciliation preserves a user-expanded group');assert.equal(await groups.last().evaluate(el=>el.open),false,'completion reconciliation preserves a user-collapsed group');
    await page.screenshot({path:path.join(out,'active-details-completed.png')});
    await page.reload({waitUntil:'domcontentloaded'});await waitSelected('one');await page.locator('.thread[data-thread-id="active-details"] .thread-row-copy').click();await waitSelected(t.id);
    assert.equal(await block.locator('[data-item-id="details-final"] .message-body').textContent(),final.text);assert.equal(await block.locator('[data-item-id="details-user"]').count(),1);
    console.log('PASS completion reconciliation: missing input/final items restored in place without a page reload; reload agrees');
    await fixture.context.close();threads.delete(t.id);
  }
  // The same official host timestamps must work with inaccurate device clocks
  // after reopening. Conversation summaries must not hydrate old tool output.
  for(const clockOffset of [-3_600_000,3_600_000]){
    const t=thread('bounded-clock','计时与按需历史回归');t.fixturePaged=true;t.fixtureOmitListedTurns=true;t.historyMode='paginated';t.status={type:'active'};
    const makeItems=id=>[{id:id+'-user',type:'userMessage',content:[{type:'text',text:'Prompt '+id}]},...Array.from({length:96},(_,i)=>({id:id+'-tool-'+i,type:'commandExecution',command:'fixture '+i,status:'completed',aggregatedOutput:'x'.repeat(2048)})),{id:id+'-answer',type:'agentMessage',text:'Answer '+id}];
    t.turns=Array.from({length:9},(_,i)=>({id:'old-'+i,status:'completed',durationMs:42000,items:makeItems('old-'+i)}));
    t.turns.push({id:'clock-active',status:'inProgress',startedAt:Math.floor(Date.now()/1000)-120,completedAt:null,durationMs:null,items:makeItems('clock-active').slice(0,-1)});threads.set(t.id,t);
    const fixture=await newContext(undefined,{clockOffset});page=fixture.page;
    await page.goto(base,{waitUntil:'domcontentloaded'});await waitSelected('one');const before=historyRequests.length;
    await page.waitForFunction(()=>/^运行中 2m /.test(document.querySelector('.thread[data-thread-id="bounded-clock"] .thread-meta')?.textContent||''));
    assert.equal(t.fixtureTimingPageReads,1,'cold sidebar reads one bounded metadata page without opening the conversation');
    await page.locator('.thread[data-thread-id="bounded-clock"] .thread-row-copy').click();await waitSelected(t.id);
    await page.waitForFunction(()=>window.__cwebAppBridge.getState().historyItemsInFlight.size===0);
    assert.equal(historyRequests.length-before,1,'entry reads one active-tail page, never all old work records');
    assert.equal(historyRequests.at(-1).sortDirection,'desc');
    assert.equal(await page.locator('[data-item-id="old-0-answer"]').textContent().then(s=>s.includes('Answer old-0')),true);
    const detail=page.locator('[data-turn-id="clock-active"] .turn-header-detail');
    assert.match(await detail.textContent(),/^2m /);const first=await detail.textContent();await page.waitForFunction(text=>document.querySelector('[data-turn-id="clock-active"] .turn-header-detail')?.textContent!==text,first,{timeout:5000});
    await page.reload({waitUntil:'domcontentloaded'});await waitSelected('one');
    await page.waitForFunction(()=>/^运行中 2m /.test(document.querySelector('.thread[data-thread-id="bounded-clock"] .thread-meta')?.textContent||''));
    assert.equal(t.fixtureTimingPageReads,2,'reload restores original running time rather than timing the browser connection');
    await page.locator('.thread[data-thread-id="bounded-clock"] .thread-row-copy').click();await waitSelected(t.id);await page.waitForFunction(()=>window.__cwebAppBridge.getState().historyItemsInFlight.size===0);assert.match(await detail.textContent(),/^2m /);
    await page.evaluate(()=>{const original=Date.now.bind(Date);Date.now=()=>original()-12*3_600_000});const second=await detail.textContent();await page.waitForFunction(text=>document.querySelector('[data-turn-id="clock-active"] .turn-header-detail')?.textContent!==text,second,{timeout:5000});
    assert.match(await page.locator('.thread[data-thread-id="bounded-clock"] .thread-meta').textContent(),/^运行中 2m /);
    const old=page.locator('[data-turn-id="old-8"]');await old.locator('.history-items-toggle').click();await old.locator('.history-items-load').click();
    await old.locator('.history-items-placeholder').waitFor({state:'detached'});assert.equal(await old.locator('.work-group[open]').count(),0,'full loading keeps the old work group collapsed by default');await old.locator('.work-group-summary').click();await old.locator('.activity-card').first().waitFor();assert.equal(await old.locator('.activity-card:visible').count(),96);
    assert.equal(historyRequests.filter(r=>r.threadId===t.id&&r.turnId==='old-8').length>=4,true,'explicit detail loading follows every official item cursor');
    await emit('turn/completed',{threadId:t.id,turn:{id:'clock-active',status:'completed',durationMs:42000}});
    assert.equal(await detail.textContent(),'42s');await delay(1200);assert.equal(await detail.textContent(),'42s');
    await fixture.context.close();threads.delete(t.id);
    console.log('PASS clock + bounded history: skew '+clockOffset+', reload, device clock adjustment, lazy details and official completed duration');
  }
  // Feed official lifecycle notifications through the real EventSource boundary.
  // Keep this isolated from composer counters and never contact a live model.
  {
    const t=thread('lifecycle','任务状态回归');
    t.turns=[{id:'finished',status:'completed',durationMs:42000,items:[{id:'empty-reasoning',type:'reasoning',summary:[],content:[]},{id:'historical-reasoning',type:'reasoning',summary:[{type:'summary_text',text:'Official reasoning summary'}],content:[]},{id:'finished-answer',type:'agentMessage',text:'Completed fixture'}]}];threads.set(t.id,t);
    const fixture=await newContext();page=fixture.page;
    await page.goto(base+'/?thread=lifecycle',{waitUntil:'domcontentloaded'});
    await page.locator('.thread[data-thread-id="lifecycle"] .thread-row-copy').click();
    await page.waitForFunction(()=>{const s=window.__cwebAppBridge.getState();return s.currentThread?.id==='lifecycle'&&!s.composerSelectionPending});
    await page.locator('.work-group-summary').first().click();await page.locator('.reasoning-card:visible').waitFor();
    assert.equal(await page.locator('[data-item-id="empty-reasoning"]').isVisible(),false);
    await page.locator('[data-item-id="historical-reasoning"] > summary').click();assert.equal(await page.locator('[data-item-id="historical-reasoning"] .reasoning-content').textContent(),'Official reasoning summary');
    assert.equal(await page.locator('[data-item-id="historical-reasoning"] .reasoning-content').isVisible(),true);
    await page.screenshot({path:path.join(out,'reasoning-expanded.png')});
    await page.locator('#openAppSettings').click();await page.waitForFunction(()=>!document.querySelector('#saveContextSettings').disabled);
    for(const [name,viewport,theme] of [['desktop-dark',{width:1440,height:900},'dark'],['desktop-light',{width:1440,height:900},'light'],['mobile-dark',{width:390,height:844},'dark'],['mobile-light',{width:390,height:844},'light']]){
      await page.setViewportSize(viewport);await page.locator('#themeSelect').selectOption(theme);
      const bounds=await page.locator('#appSettingsModal .modal-card').boundingBox();assert.ok(bounds.x>=0&&bounds.x+bounds.width<=viewport.width);
      for(const [tab, id] of [['General','showReasoning'],['Models','earlyCompactionEnabled']]){
        await page.locator('#settingsNav'+tab).click();
        const box=await page.locator('#'+id).boundingBox();assert.ok(box.width>=44&&box.height>=44);
      }
      await page.locator('#settingsNavGeneral').click();
      assert.equal(await page.locator('#showReasoning').getAttribute('role'),'switch');
      assert.equal(await page.locator('#appSettingsModal .modal-card').evaluate(el=>el.scrollWidth<=el.clientWidth),true);
      await page.waitForTimeout(200);
      await page.screenshot({path:path.join(out,'settings-'+name+'.png')});
    }
    await page.setViewportSize({width:1440,height:900});await page.locator('#themeSelect').selectOption('dark');
    assert.equal(await page.locator('#showReasoning').isChecked(),true);await page.locator('#showReasoning').uncheck();
    await page.locator('#settingsNavModels').click();await page.locator('#earlyCompactionEnabled').check();await page.locator('#earlyCompactionThreshold').fill('200000');await page.locator('#saveContextSettings').click();
    await page.waitForFunction(()=>document.querySelector('#contextSettingsStatus').textContent.includes('已保存'));assert.deepEqual(contextPolicy,{enabled:true,thresholdTokens:200000});
    await page.locator('#closeAppSettings').click();assert.equal(await page.locator('[data-item-id="historical-reasoning"]').isVisible(),false);
    await page.reload({waitUntil:'domcontentloaded'});await waitSelected('one');await page.locator('.thread[data-thread-id="lifecycle"] .thread-row-copy').click();await waitSelected('lifecycle');
    await page.locator('#openAppSettings').click();await page.waitForFunction(()=>!document.querySelector('#saveContextSettings').disabled);
    assert.equal(await page.locator('#showReasoning').isChecked(),false);assert.equal(await page.locator('#earlyCompactionEnabled').isChecked(),true);
    await page.locator('#settingsNavGeneral').click();await page.locator('#showReasoning').check();await page.locator('#settingsNavModels').click();await page.locator('#earlyCompactionEnabled').uncheck();await page.locator('#saveContextSettings').click();
    await page.waitForFunction(()=>document.querySelector('#contextSettingsStatus').textContent.includes('已保存'));await page.locator('#closeAppSettings').click();
    await page.locator('.work-group-summary').first().click();await page.locator('.reasoning-card:visible').waitFor();
    console.log('PASS reasoning + context settings: official summaries, pure-reasoning groups, hide/show, reload and persisted threshold');
    const snapshot=()=>page.evaluate(()=>({status:document.querySelector('#statusLine').textContent,blocks:[...document.querySelectorAll('#timeline > .turn-block')].map(b=>({id:b.dataset.turnId,title:b.querySelector('.turn-header-title')?.textContent,detail:b.querySelector('.turn-header-detail')?.textContent,active:!!b.querySelector('.turn-header-state.active')})),events:[...document.querySelectorAll('#timeline .protocol-work-event')].map(n=>n.dataset.protocolMethod),logged:window.__cwebAppBridge.getState().officialEvents.map(e=>e.method)}));
    await emit('account/rateLimits/updated',{rateLimits:{primary:{usedPercent:13}}});
    await emit('thread/goal/updated',{threadId:t.id,goal:{status:'active'}});
    await emit('thread/prediction/updated',{threadId:t.id,sourceTurnId:'finished',status:'completed'});
    let view=await snapshot();assert.deepEqual(view.events,[],'metadata belongs in the official event log, not the work process');assert.equal(view.blocks.length,1);assert.equal(view.blocks[0].detail,'42s');
    assert.ok(view.logged.includes('account/rateLimits/updated'));assert.ok(view.logged.includes('thread/prediction/updated'));
    console.log('PASS lifecycle: global/thread metadata stays logged without creating work');
    t.status={type:'active'};
    await emit('turn/started',{threadId:t.id,turn:{id:'external',status:'inProgress',items:[]}});
    await emit('account/rateLimits/updated',{rateLimits:{primary:{usedPercent:14}}});
    await emit('turn/futureWork/updated',{threadId:t.id,turnId:'external',message:'Forward-compatible work'});
    await emit('item/started',{threadId:t.id,turnId:'external',item:{id:'streaming-reasoning',type:'reasoning',summary:[],content:[]}});
    const extWorkGroup=page.locator('[data-turn-id="external"] .work-group').first();
    assert.equal(await extWorkGroup.evaluate(el=>el.open),false,'live work group defaults to collapsed until user opens it');
    assert.equal(await page.locator('[data-item-id="streaming-reasoning"]').isVisible(),false);
    await emit('item/reasoning/summaryTextDelta',{threadId:t.id,turnId:'external',itemId:'streaming-reasoning',summaryIndex:0,delta:'Live official reasoning'});
    assert.equal(await extWorkGroup.evaluate(el=>el.open),false,'streamed reasoning deltas keep work group collapsed until user opens it');
    await extWorkGroup.locator('.work-group-summary').click();
    assert.equal(await extWorkGroup.evaluate(el=>el.open),true,'clicking summary opens work group on user request');
    const liveReasoning=page.locator('[data-item-id="streaming-reasoning"]');await liveReasoning.locator('summary').click();assert.equal(await liveReasoning.locator('.reasoning-content').textContent(),'Live official reasoning');
    await emit('item/completed',{threadId:t.id,turnId:'external',item:{id:'streaming-reasoning',type:'reasoning',summary:[],content:[]}});
    assert.equal(await liveReasoning.locator('.reasoning-content').textContent(),'Live official reasoning','empty completion must not erase received deltas');
    await emit('item/reasoning/summaryTextDelta',{threadId:t.id,turnId:'external',itemId:'buffered-reasoning',summaryIndex:0,delta:'Buffered summary'});
    await emit('item/started',{threadId:t.id,turnId:'external',item:{id:'buffered-reasoning',type:'reasoning',summary:[],content:[]}});
    await emit('item/reasoning/summaryTextDelta',{threadId:t.id,turnId:'external',itemId:'buffered-reasoning',summaryIndex:1,delta:'Second part'});
    await emit('item/completed',{threadId:t.id,turnId:'external',item:{id:'buffered-reasoning',type:'reasoning',summary:[],content:[]}});
    const bufferedReasoning=page.locator('[data-item-id="buffered-reasoning"]');await bufferedReasoning.locator('summary').click();
    assert.equal(await bufferedReasoning.locator('.reasoning-content').textContent(),'Buffered summarySecond part','buffered indexed parts must survive completion without duplication');
    view=await snapshot();assert.equal(view.blocks.find(b=>b.id==='external')?.active,true);assert.deepEqual(view.events,['turn/futureWork/updated']);assert.equal(view.blocks.find(b=>b.id==='external').detail,'','missing timing is not a zero-second duration');
    t.turns.push({id:'external',status:'completed',items:[]});
    await emit('turn/completed',{threadId:t.id,turn:{id:'external',status:'completed',items:[]}});
    await page.waitForTimeout(500);
    const replay=page.locator('[data-turn-id="external"] .work-group');
    if(await replay.count()&&!(await replay.first().evaluate(el=>el.open)))await replay.first().locator('summary').first().click();
    assert.equal(await page.locator('[data-item-id="streaming-reasoning"] .reasoning-content').textContent(),'Live official reasoning','the completed turn refresh must retain the received summary');
    view=await snapshot();assert.equal(view.status,'就绪');assert.equal(view.blocks.find(b=>b.id==='external').active,false,'nested terminal ID must settle the header immediately');assert.equal(view.blocks.find(b=>b.id==='external').title,'已处理');
    await emit('thread/goal/updated',{threadId:t.id,turnId:'ghost',goal:{status:'completed'}});
    await emit('account/updated',{});
    await emit('turn/futureWork/updated',{threadId:t.id,turnId:'ghost',message:'Unknown turn'});
    await emit('turn/futureWork/updated',{threadId:'two',turnId:'foreign',message:'Other conversation'});
    view=await snapshot();assert.equal(view.status,'就绪');assert.equal(view.blocks.length,2,'unknown/foreign/late metadata must not invent turns');assert.equal(view.blocks.some(b=>b.active),false);
    console.log('PASS lifecycle: nested completion settles immediately; late metadata cannot resurrect work');
    // A delayed completion for an older turn must not stop a newer one.
    t.status={type:'active'};t.turns.push({id:'newer',status:'inProgress',items:[]});
    await emit('turn/started',{threadId:t.id,turn:{id:'newer',status:'inProgress',items:[]}});
    await emit('turn/futureWork/updated',{threadId:t.id,turnId:'newer',message:'New work'});
    await emit('turn/completed',{threadId:t.id,turn:{id:'external',status:'completed',items:[]}});
    view=await snapshot();assert.equal(view.status,'运行中');assert.equal(view.blocks.find(b=>b.id==='newer')?.active,true);
    for(const status of ['failed','interrupted','completed']){
      await emit('turn/completed',{threadId:t.id,turn:{id:'newer',status,durationMs:0,items:[]}});
      view=await snapshot();assert.equal(view.status,'就绪');assert.equal(view.blocks.some(b=>b.active),false);assert.equal(view.blocks.find(b=>b.id==='newer').detail,'0s','an explicit zero duration is preserved');
      assert.equal(await page.locator('[data-turn-id="newer"] .turn-header-state').textContent(),{failed:'失败',interrupted:'已中断',completed:'任务完成'}[status],'failed/interrupted turns must not be mislabeled as successful');
    }
    // Thread-level activity and a late active snapshot do not identify a new
    // lifecycle for a turn that the browser already observed as completed.
    t.status={type:'active'};t.turns.find(turn=>turn.id==='newer').status='inProgress';
    await emit('thread/status/changed',{threadId:t.id,status:{type:'active',activeFlags:[]}});
    await page.waitForFunction(()=>document.querySelector('#statusLine').textContent==='运行中');
    assert.equal(await page.locator('[data-turn-id="newer"] .turn-header-state.active').count(),0);
    assert.equal(await page.locator('[data-turn-id="newer"] .turn-header-state').textContent(),'任务完成','ambiguous thread activity preserves the known terminal header');
    await emit('turn/started',{threadId:t.id,turn:{id:'newer',status:'inProgress',startedAt:Math.floor(Date.now()/1000),items:[]}});
    assert.equal(await page.locator('[data-turn-id="newer"] .turn-header-state.active').count(),0);
    assert.equal(await page.locator('[data-turn-id="newer"] .turn-header-state').textContent(),'任务完成','replaying a start for an already terminal ID does not resurrect history');
    t.turns.find(turn=>turn.id==='newer').status='completed';const next={id:'newest',status:'inProgress',startedAt:Math.floor(Date.now()/1000),items:[]};t.turns.push(next);
    await emit('turn/started',{threadId:t.id,turn:next});assert.equal(await page.evaluate(()=>window.__cwebAppBridge.getState().officialActiveTurnId),'newest');
    await emit('turn/futureWork/updated',{threadId:t.id,turnId:'newest',message:'Real next work'});await page.locator('[data-turn-id="newest"] .turn-header-state.active').waitFor();
    await emit('turn/completed',{threadId:t.id,turn:{id:'newer',status:'completed',durationMs:0,items:[]}});
    view=await snapshot();assert.equal(view.status,'运行中');assert.equal(view.blocks.find(b=>b.id==='newest').active,true,'a real new turn ID starts work and survives old completion replays');assert.equal(view.blocks.find(b=>b.id==='newer').active,false);
    await emit('turn/completed',{threadId:t.id,turn:{id:'newest',status:'completed',durationMs:0,items:[]}});view=await snapshot();assert.equal(view.status,'就绪');assert.equal(view.blocks.some(b=>b.active),false);assert.equal(view.blocks.find(b=>b.id==='newest').detail,'0s');
    console.log('PASS lifecycle: terminal history survives ambiguous activity and old-ID start replay; new-ID start runs; old completion preserves newer work; zero duration settles');
    await fixture.context.close();threads.delete(t.id);
  }
  const ui=await newContext();page=ui.page;
  await page.goto(base,{waitUntil:'domcontentloaded'});await waitSelected('one');
  await page.locator('#prompt').fill('会话一草稿');await page.locator('.thread[data-thread-id="two"] .thread-row-copy').click();await waitSelected('two');assert.equal(await page.locator('#prompt').inputValue(),'');
  await page.locator('#prompt').fill('会话二草稿');await page.locator('.thread[data-thread-id="one"] .thread-row-copy').click();await waitSelected('one');assert.equal(await page.locator('#prompt').inputValue(),'会话一草稿');
  await page.reload({waitUntil:'domcontentloaded'});await waitSelected('one');assert.equal(await page.locator('#prompt').inputValue(),'会话一草稿');
  console.log('PASS drafts: switching + reload');
  uploadDelay=700;turnDelay=300;
  await page.locator('#attachmentInput').setInputFiles({name:'sample.txt',mimeType:'text/plain',buffer:Buffer.from('fixture only')});
  await page.locator('#prompt').fill('Send only once');await page.locator('#prompt').press('Enter');await page.locator('#prompt').press('Enter');await page.locator('#send').evaluate(node=>node.click());
  await page.waitForFunction(()=>document.querySelector('#prompt')?.value==='',{},{timeout:15000});await delay(1200);
  assert.equal(counters.starts,1);assert.equal(counters.uploads,1);console.log('PASS duplicate guard: Enter twice + click during upload');
  {
    const official=threads.get('one').turns[0].items.find(item=>item.type==='userMessage');
    await emit('item/started',{threadId:'one',turnId:'turn-1',item:official});await emit('item/completed',{threadId:'one',turnId:'turn-1',item:official});
    assert.equal(await page.locator('[data-turn-id="turn-1"] .message.user.item').count(),1,'attachment optimistic echo reconciles with the official message exactly once');
    console.log('PASS attachment echo: started/completed leave one user bubble');
  }
  {
    await page.evaluate(()=>{window.__cwebDirectSteerMode=true});
    await page.locator('#prompt').fill('Adjust the active turn');await page.locator('#prompt').press('Enter');await delay(500);
    console.log('STEER_STATUS',JSON.stringify({counters,status:await page.locator('#deliveryStatus').textContent(),disabled:await page.locator('#send').isDisabled()}));
    assert.equal(await page.locator('#send').isDisabled(),false,'accepted steer must release delivery state');
    assert.equal(await page.locator('#deliveryStatus').textContent(),'');
    assert.equal(await page.evaluate(()=>Object.keys(localStorage).filter(key=>key.includes('pending_submission')).length),0);
    console.log('PASS steer: official turnId acknowledgment clears visible and persisted delivery state');
    steerDelay=500;await page.locator('#prompt').fill('Same next direction');await page.locator('#prompt').press('Enter');await page.locator('#prompt').press('Enter');await page.locator('#send').evaluate(node=>node.click());
    await page.waitForFunction(()=>document.querySelector('#prompt').value==='');await page.locator('#prompt').fill('Same next direction');await delay(750);
    assert.equal(counters.steers,2);assert.equal(await page.locator('#prompt').inputValue(),'Same next direction');assert.equal(await page.locator('#send').isDisabled(),false);
    assert.notEqual(steerRequests[0].clientRequestId,steerRequests[1].clientRequestId);assert.ok(steerRequests.every(params=>params.expectedTurnId==='turn-1'));assert.equal(counters.starts,1);
    console.log('PASS steer: repeated Enter/click coalesces; a later steer has a new ID and keeps its next identical draft');
    steerDelay=30;steerFailure=400;await page.locator('#prompt').fill('Rejected draft');await page.locator('#prompt').press('Enter');await delay(250);
    assert.equal(await page.locator('#prompt').inputValue(),'Rejected draft');assert.equal(await page.locator('#send').isDisabled(),false);assert.equal(await page.locator('#deliveryStatus').textContent(),'');
    await page.locator('#prompt').press('Enter');await delay(250);assert.equal(counters.steers,4);assert.equal(await page.locator('#send').isDisabled(),false);assert.equal(await page.locator('#prompt').inputValue(),'');
    console.log('PASS steer: definite rejection restores the draft and allows intentional retry');
    const oldSteerAcknowledged=page.waitForResponse(response=>{
      if(!response.url().includes('/api/rpc'))return false;
      try{const body=response.request().postDataJSON();return body?.method==='turn/steer'&&body.params?.input?.some(item=>item.text==='Old conversation steer');}catch{return false;}
    });
    steerDelay=500;await page.locator('#prompt').fill('Old conversation steer');await page.locator('#prompt').press('Enter');await page.waitForFunction(()=>document.querySelector('#prompt').value==='');
    threads.get('one').turns[0].status='inProgress';threads.get('one').status={type:'active'};
    await page.locator('.thread[data-thread-id="two"] .thread-row-copy').click();await waitSelected('two');await page.locator('#prompt').fill('Other conversation draft');
    await oldSteerAcknowledged;
    await page.waitForFunction(()=>{const s=window.__cwebAppBridge.getState();return s.currentThread?.id==='two'&&!s.preparingSubmission&&!s.steeringBusy&&!s.composerSelectionPending&&!document.querySelector('#send').disabled;});
    assert.equal(await page.locator('#prompt').inputValue(),'Other conversation draft');assert.equal(await page.locator('#send').isDisabled(),false);
    await page.locator('.thread[data-thread-id="one"] .thread-row-copy').click();await waitSelected('one');await delay(150);
    console.log('PASS steer: navigation during acknowledgment preserves the other conversation draft');
    steerDelay=30;steerFailure=504;await page.locator('#prompt').fill('Unknown outcome');await page.locator('#prompt').press('Enter');await delay(250);
    assert.equal(counters.steers,6);assert.equal(await page.locator('#send').isDisabled(),true);assert.ok((await page.locator('#deliveryStatus').textContent()).includes('确认'));
    await page.locator('#prompt').fill('Do not duplicate');await page.locator('#prompt').press('Enter');await delay(200);assert.equal(counters.steers,6);
    await page.reload({waitUntil:'domcontentloaded'});await waitSelected('one');await delay(300);
    assert.equal(counters.steers,6);assert.equal(await page.locator('#send').isDisabled(),true);assert.ok((await page.locator('#deliveryStatus').textContent()).includes('确认'));
    console.log('PASS steer: uncertain delivery blocks duplicate sends across refresh and does not treat the existing turn as confirmation');
    await page.evaluate(()=>{for(const key of Object.keys(localStorage))if(key.includes('pending_submission'))localStorage.removeItem(key)});
    threads.get('one').turns[0].status='completed';threads.get('one').status={type:'idle'};
    await page.reload({waitUntil:'domcontentloaded'});await waitSelected('one');await page.locator('#prompt').fill('');
  }
  await emit('turn/completed',{threadId:'one',turn:{id:'turn-1',status:'completed'}});await delay(600);
  failUpload=true;uploadDelay=20;
  await page.locator('#attachmentInput').setInputFiles({name:'retry.txt',mimeType:'text/plain',buffer:Buffer.from('retry fixture')});
  await page.locator('.attachment-retry').waitFor();await page.locator('.attachment-retry').click();await page.locator('.attachment-chip[data-status="uploaded"]').waitFor();assert.equal(counters.uploads,3);console.log('PASS file upload: inline error + one-file retry');
  await page.locator('.attachment-remove').click();await page.locator('#prompt').fill('');
  uploadDelay=1000;await page.locator('#attachmentInput').setInputFiles({name:'cancel.txt',mimeType:'text/plain',buffer:Buffer.from('cancel fixture')});await page.locator('.attachment-chip[data-status="uploading"]').waitFor();await page.locator('.attachment-remove').click();await delay(1100);assert.equal(await page.locator('.attachment-chip').count(),0);assert.equal(counters.starts,1);uploadDelay=20;console.log('PASS upload: cancelling one in-flight file does not send a message or resurrect the file');
  turnDelay=500;
  await page.locator('#prompt').fill('Keep the next draft');await page.locator('#prompt').press('Enter');
  await page.waitForFunction(()=>document.querySelector('#prompt').value==='');await page.locator('#prompt').fill('Keep the next draft');
  await delay(800);assert.equal(await page.locator('#prompt').inputValue(),'Keep the next draft');assert.equal(counters.starts,2);
  await emit('turn/completed',{threadId:'one',turn:{id:'turn-2',status:'completed'}});await delay(500);await page.locator('#prompt').fill('');
  console.log('PASS delivery: identical next draft is not cleared by an older acknowledgment');
  await page.locator('.thread[data-thread-id="two"] .thread-menu-button').click();await page.locator('.thread[data-thread-id="two"] .thread-menu-action').filter({hasText:'重命名'}).click();
  await page.locator('.action-dialog input').fill('新名称');await page.locator('.action-dialog button[type="submit"]').click();await page.locator('.action-dialog').waitFor({state:'detached'});await page.locator('.thread-title').filter({hasText:'新名称'}).waitFor();console.log('PASS rename: app dialog');
  await page.locator('.thread[data-thread-id="two"] .thread-menu-button').click();await page.locator('.thread[data-thread-id="two"] .thread-menu-action').filter({hasText:'归档'}).click();await page.locator('.toast-action').filter({hasText:'撤销'}).click();await page.locator('.thread[data-thread-id="two"]').waitFor();assert.equal(counters.archives,1);assert.equal(counters.restores,1);console.log('PASS archive: undo');
  await page.locator('.thread[data-thread-id="two"] .thread-menu-button').click();await page.locator('.thread[data-thread-id="two"] .thread-menu-action').filter({hasText:'删除'}).click();assert.equal(await page.locator('.action-dialog form').getAttribute('aria-modal'),'true');assert.equal(await page.evaluate(()=>document.activeElement?.textContent),'取消');await page.locator('.action-dialog button[type="submit"]').focus();await page.keyboard.press('Tab');assert.equal(await page.evaluate(()=>document.activeElement?.textContent),'取消');await page.keyboard.press('Escape');await page.locator('.action-dialog').waitFor({state:'detached'});assert.ok(await page.locator('.thread[data-thread-id="two"]').isVisible());console.log('PASS delete: safe initial focus, focus trap, Escape cancels without deletion');
  await emit('turn/started',{threadId:'two',turn:{id:'background-turn'}});await page.locator('.thread[data-thread-id="two"][data-activity="running"]').waitFor();
  await emit('turn/completed',{threadId:'two',turn:{id:'background-turn',status:'failed'}});await page.locator('.thread[data-thread-id="two"][data-activity="error"]').waitFor();console.log('PASS sidebar: non-selected thread running + failure');
  await emit('turn/started',{threadId:'two',turn:{id:'turn-ext-sidebar-live'}});
  await emit('thread/status/changed',{threadId:'two',status:{type:'idle'}});
  await emit('turn/completed',{threadId:'two',turn:{id:'background-turn',status:'completed'}});
  await delay(200);
  assert.equal(await page.locator('.thread[data-thread-id="two"]').getAttribute('data-activity'),'running');
  await emit('turn/completed',{threadId:'two',turn:{id:'turn-ext-sidebar-live',status:'completed'}});
  await page.locator('.thread[data-thread-id="two"][data-activity="idle"]').waitFor();
  console.log('PASS sidebar: native idle and stale completion cannot end the live external turn');
  const sidebarTarget=page.locator('.thread[data-thread-id="two"] .thread-row-copy');
  await sidebarTarget.scrollIntoViewIfNeeded();const pressedBox=await sidebarTarget.boundingBox();
  await page.mouse.move(pressedBox.x+pressedBox.width/2,pressedBox.y+pressedBox.height/2);await page.mouse.down();
  await sidebarTarget.evaluate(node=>{window.__pressedSidebarNode=node});
  await emit('thread/status/changed',{threadId:'two',status:{type:'idle'}});await delay(200);
  assert.equal(await page.evaluate(()=>window.__pressedSidebarNode.isConnected),true,'refresh must preserve the pressed button until click');
  await page.mouse.up();await waitSelected('two');
  await page.locator('.thread[data-thread-id="one"] .thread-row-copy').click();await waitSelected('one');
  console.log('PASS sidebar: refresh between pointer down/up preserves navigation');


  await page.setViewportSize({width:390,height:844});await delay(500);
  for(let attempt=0;attempt<2;attempt++){await page.locator('#menuToggle').click();assert.equal(await page.evaluate(()=>document.activeElement?.id),'sidebar');await page.keyboard.press('Tab');assert.notEqual(await page.evaluate(()=>document.activeElement?.id),'prompt');await page.keyboard.press('Escape');assert.equal(await page.evaluate(()=>document.activeElement?.id),'menuToggle');}console.log('PASS sidebar: reopening never focuses the search input, keyboard containment and focus restore remain intact');
  const mobile=await page.evaluate(()=>({overflow:document.documentElement.scrollWidth>innerWidth,controls:['send','attachButton','modelSelect','effortSelect','menuToggle'].map(id=>({id,height:document.getElementById(id).getBoundingClientRect().height}))}));assert.equal(mobile.overflow,false);for(const control of mobile.controls)assert.ok(control.height>=44,JSON.stringify(control));await page.screenshot({path:path.join(out,'mobile.png')});console.log('PASS phone: no horizontal overflow, controls >=44px');
  const scrollToggle = page.locator('.composer-right > #autoScrollToggle');
  assert.equal(await page.locator('.composer-secondary-menu,.composer-secondary-usage').count(), 0);
  assert.ok(await scrollToggle.isVisible());
  await scrollToggle.click();
  assert.equal(await scrollToggle.getAttribute('aria-pressed'), 'false');
  assert.equal(await page.evaluate(() => localStorage.getItem('cweb_auto_scroll_v1')), '0');
  await page.keyboard.press('Escape');
  assert.ok(await scrollToggle.isVisible());
  await scrollToggle.press('Space');
  assert.equal(await scrollToggle.getAttribute('aria-pressed'), 'true');
  assert.equal(await page.evaluate(() => localStorage.getItem('cweb_auto_scroll_v1')), '1');
  console.log('PASS phone: auto-scroll stays directly accessible by touch and keyboard');
  for(const height of [568,320]){await page.setViewportSize({width:320,height});await delay(150);assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth>innerWidth),false);assert.ok(await page.locator('#send').isVisible());}console.log('PASS small phone: 320px and short viewport remain bounded');
  await page.setViewportSize({width:390,height:844});
  // The inline catalog has one local source. Exercise its error and retry path.
  partialReads=Infinity;await page.reload({waitUntil:'domcontentloaded'});
  await page.locator('#menuToggle').click();
  await page.locator('#toolkitQuickCollections').click();
  await page.locator('.collections-state.error').waitFor();
  assert.doesNotMatch(await page.locator('.collections-state.error').textContent(), /离线/);
  partialReads=0;
  await page.locator('.collections-retry').click();
  await page.locator('.collection-card[data-collection-id="c-demo"]').waitFor();
  assert.equal(await page.locator('.collections-state.error').count(),0);
  console.log('PASS inline collection list: retry restores the local catalog, no false offline claim');
  await page.setViewportSize({width:1440,height:900});await delay(400);await page.locator('#homeButton').click();
  await page.locator('#prompt').fill('From home with an attachment');await page.locator('#attachmentInput').setInputFiles({name:'home.txt',mimeType:'text/plain',buffer:Buffer.from('home fixture')});
  const previousStarts=counters.starts;await page.locator('#prompt').press('Enter');await page.locator('#prompt').press('Enter');
  await page.waitForFunction(()=>document.querySelector('#prompt').value==='',{},{timeout:15000});await delay(1000);
  assert.equal(counters.creates,1);assert.equal(counters.starts,previousStarts+1);assert.equal(lastUploadWorkspace,'/fixture/workspaces/new-1');console.log('PASS home: double Enter creates one conversation and uploads to its own folder');
  // An old send's 400ms refresh must never override a newer explicit navigation.
  const secondThreadTitle=threads.get('two').name;
  await page.locator('.thread[data-thread-id="one"] .thread-row-copy').click();
  await waitSelected('one');
  const beforeNav=counters.starts;
  await page.locator('#prompt').fill('navigation regression');await page.locator('#prompt').press('Enter');
  await page.waitForFunction(()=>document.querySelector('#prompt').value==='');
  await delay(turnDelay+80);
  await page.locator('.thread[data-thread-id="two"] .thread-row-copy').click();
  await page.waitForFunction(title=>document.querySelector('#threadTitle')?.textContent===title,secondThreadTitle);
  await delay(650);
  assert.equal(await page.locator('#threadTitle').textContent(),secondThreadTitle);
  assert.equal(counters.starts,beforeNav+1);
  await emit('turn/completed',{threadId:'one',turn:{id:'turn-'+counters.starts,status:'completed'}});
  console.log('PASS navigation: delayed post-send refresh cannot pull the user into the previous conversation');
  await page.locator('.thread[data-thread-id="one"] .thread-row-copy').click();
  await waitSelected('one');
  await page.waitForFunction(()=>{const s=window.__cwebAppBridge.getState();return !s.activeTurnId&&!s.officialThreadActive&&!s.preparingSubmission&&!s.pendingSubmission&&!s.composerSelectionPending});
  const submitDialog=()=>page.locator('.action-dialog button[type="submit"]').click();
  await page.locator('.turn-actions').last().click();await page.locator('.action-dialog select').selectOption('fork');await submitDialog();
  await page.locator('.action-dialog h2').filter({hasText:'创建分支'}).waitFor();await submitDialog();
  await page.waitForFunction(()=>document.querySelector('#threadTitle')?.textContent==='分支会话');
  assert.equal(counters.forks,1);assert.ok(threads.get('one').turns.length>0);
  console.log('PASS official fork: independent conversation, original history unchanged');
  const removedTurnId=await page.locator('.turn-actions').last().evaluate(node=>node.closest('[data-turn-id]').dataset.turnId);
  await page.locator('.turn-actions').last().click();await page.locator('.action-dialog select').selectOption('revert');await submitDialog();
  await page.locator('.action-dialog p').filter({hasText:'不会撤销磁盘上的代码修改'}).waitFor();await submitDialog();
  await page.locator('.action-dialog').waitFor({state:'detached'});assert.equal(counters.reverts,1);
  await waitSelected('fork-1');
  assert.equal(await page.locator(`[data-turn-id="${removedTurnId}"]`).count(),0,'reverted history must disappear, not be merged back from the live DOM');
  console.log('PASS official revert: confirmation, native target and original history preservation');
  await ui.context.close();
  {
    const t=thread('image-echo','图片回显回归');t.fixturePaged=true;t.historyMode='paginated';threads.set(t.id,t);const fixture=await newContext();page=fixture.page;
    await page.goto(base,{waitUntil:'domcontentloaded'});await waitSelected('one');await page.locator('.thread[data-thread-id="image-echo"] .thread-row-copy').click();await waitSelected(t.id);
    const png='iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jJH0AAAAASUVORK5CYII=';
    const before=counters.starts;turnDelay=30;
    await page.locator('#attachmentInput').setInputFiles({name:'image.png',mimeType:'image/png',buffer:Buffer.from(png,'base64')});await page.locator('.attachment-chip[data-status="uploaded"]').waitFor();
    await page.locator('#prompt').fill('One picture, one message');await page.locator('#prompt').press('Enter');
    await page.waitForFunction(()=>window.__cwebAppBridge.getState().activeTurnId&&document.querySelector('[data-optimistic-user="1"]'));
    const turn=t.turns.at(-1),official={...turn.items[0],content:[...turn.items[0].content.filter(item=>item.type==='text'),{type:'image',url:'data:image/png;base64,'+png}]};turn.items[0]=official;
    await emit('item/started',{threadId:t.id,turnId:turn.id,item:turn.items[1]});
    const messageOrder=()=>page.locator(`[data-turn-id="${turn.id}"] > .message.item`).evaluateAll(nodes=>nodes.map(node=>node.classList.contains('user')?'user':'agent'));
    t.fixtureHideInput=true;
    const historyRestored=page.waitForResponse(response=>{try{const body=response.request().postDataJSON();return body?.method==='thread/items/list'&&body.params.threadId===t.id}catch{return false}});
    await page.evaluate(async()=>{for(const es of window.__fixtureEvents)if(!es.closed)await es.onmessage?.({data:JSON.stringify({type:'connected',payload:{codexReady:true,runtimeBootId:'fixture-boot',pendingServerRequests:[],activePlans:[]}})})});
    await historyRestored;await page.waitForFunction(()=>window.__cwebAppBridge.getState().historyItemsInFlight.size===0);
    assert.deepEqual(await messageOrder(),['user','agent'],'answer-only hydration preserves the original optimistic input position');
    t.fixtureHideInput=false;
    await emit('item/started',{threadId:t.id,turnId:turn.id,item:official});await emit('item/completed',{threadId:t.id,turnId:turn.id,item:official});
    assert.equal(await page.locator(`[data-turn-id="${turn.id}"] .message.user.item`).count(),1);assert.equal(await page.locator(`[data-turn-id="${turn.id}"] .message-image`).count(),1);assert.equal(counters.starts,before+1);
    assert.deepEqual(await messageOrder(),['user','agent'],'late input echo must replace the original slot, not append below the streamed answer');
    await emit('turn/completed',{threadId:t.id,turn:{id:turn.id,status:'completed',itemsView:'summary',items:[turn.items[1]]}});
    assert.deepEqual(await messageOrder(),['user','agent'],'answer-only completion must not invert the preserved input');
    await delay(3_500);assert.deepEqual(await messageOrder(),['user','agent'],'automatic completion reconciliation keeps chronology without a page reload');
    await page.screenshot({path:path.join(out,'image-echo-single.png')});
    await page.reload({waitUntil:'domcontentloaded'});await waitSelected('one');await page.locator('.thread[data-thread-id="image-echo"] .thread-row-copy').click();await waitSelected(t.id);
    assert.equal(await page.locator(`[data-turn-id="${turn.id}"] .message.user.item`).count(),1);assert.equal(counters.starts,before+1);
    await fixture.context.close();threads.delete(t.id);console.log('PASS real image send: one request and one bubble through optimistic/live confirmation and reopening');
  }
  {
    const t=thread('missing-live-input','缺失实时输入回显回归');t.fixturePaged=true;t.historyMode='paginated';threads.set(t.id,t);const fixture=await newContext();page=fixture.page;
    await page.goto(base,{waitUntil:'domcontentloaded'});await waitSelected('one');await page.locator('.thread[data-thread-id="missing-live-input"] .thread-row-copy').click();await waitSelected(t.id);
    const before=counters.starts;await page.locator('#prompt').fill('Input must never disappear at completion');await page.locator('#prompt').press('Enter');
    await page.waitForFunction(()=>window.__cwebAppBridge.getState().activeTurnId&&document.querySelector('[data-optimistic-user="1"]'));
    const turn=t.turns.at(-1),block=page.locator(`[data-turn-id="${turn.id}"]`);
    await emit('item/completed',{threadId:t.id,turnId:turn.id,item:turn.items[1]});
    await emit('turn/completed',{threadId:t.id,turn:{id:turn.id,status:'completed',itemsView:'notLoaded',items:[]}});
    assert.equal(await block.locator('.message.user.item').count(),1,'even without any native user notification, terminal rendering keeps the optimistic input');
    assert.equal(await block.locator('.message.user.item .message-text').textContent(),'Input must never disappear at completion');
    await page.waitForFunction(id=>document.querySelector(`[data-turn-id="${id}"] .message.user.item:not([data-optimistic-user="1"])`),turn.id,{timeout:15000});
    assert.equal(await block.locator('.message.user.item').count(),1);assert.equal(await block.locator('.message.agent.item').count(),1);assert.equal(counters.starts,before+1);
    assert.deepEqual(await block.locator(':scope > .message.item').evaluateAll(nodes=>nodes.map(node=>node.classList.contains('user')?'user':'agent')),['user','agent']);
    await page.screenshot({path:path.join(out,'completion-input-retained.png')});
    await fixture.context.close();threads.delete(t.id);console.log('PASS missing live input: optimistic message survives completion and is replaced in place by authoritative history without refresh');
  }
  {
    const t=thread('parity-ux','工作过程折叠保持、官方上下文栏、压缩反馈与外部排队发送回归');t.fixturePaged=true;t.historyMode='paginated';threads.set(t.id,t);
    const extraModels=[
      {id:'agy/gemini-4-argon',model:'agy/gemini-4-argon',displayName:'Gemini 4 Argon (Antigravity)',contextWindow:1048576,supportedReasoningEfforts:[{reasoningEffort:'high'}],defaultReasoningEffort:'high'},
      {id:'agy/gpt-oss-120b',model:'agy/gpt-oss-120b',displayName:'GPT-OSS 120B (Antigravity)',contextWindow:131072,supportedReasoningEfforts:[{reasoningEffort:'medium'}],defaultReasoningEffort:'medium'},
      {id:'dsh/no-window',model:'dsh/no-window',displayName:'Harness (Test)',contextWindow:null,supportedReasoningEfforts:[{reasoningEffort:'high'}],defaultReasoningEffort:'high'},
    ];
    const fixture=await newContext({width:1440,height:900},{extraModels});
    page=fixture.page;
    await page.goto(base,{waitUntil:'domcontentloaded'});await waitSelected('one');await page.locator('.thread[data-thread-id="parity-ux"] .thread-row-copy').click();await waitSelected(t.id);
    await page.waitForFunction(()=>[...document.getElementById('modelSelect').options].some(o=>o.value==='agy/gemini-4-argon'));
    turnDelay=420;
    await page.locator('#prompt').fill('Verify default-collapsed work group and silky 1-click send');
    await page.locator('#prompt').focus();
    const sendTapState=await page.evaluate(async()=>{
      const btn=document.getElementById('send');
      const down=new PointerEvent('pointerdown',{bubbles:true,cancelable:true,pointerType:'touch'});
      const downPrevented=!btn.dispatchEvent(down);
      const focusKeptBeforeClick=document.activeElement?.id==='prompt';
      btn.click();
      await Promise.resolve();
      return{
        downPrevented,
        focusKeptBeforeClick,
        focusAfterClick:document.activeElement?.id,
        promptAfterClick:document.getElementById('prompt').value,
        sendDisabledImmediately:btn.disabled,
        optimisticRenderedImmediately:document.querySelectorAll('#timeline .message.user.item').length>=1,
      };
    });
    assert.equal(sendTapState.downPrevented,true,'#send pointerdown prevents focus-stealing blur on mobile/desktop');
    assert.equal(sendTapState.focusKeptBeforeClick,true,'#prompt stays focused across pointerdown so soft keyboard never shifts #send before click');
    assert.equal(sendTapState.promptAfterClick,'','composer clears synchronously on Frame 1 before RPC round-trip');
    assert.equal(sendTapState.sendDisabledImmediately,true,'#send disables immediately on Frame 1 while submission dispatches');
    assert.equal(sendTapState.optimisticRenderedImmediately,true,'optimistic user bubble mounts synchronously on Frame 1');
    await page.waitForFunction(()=>window.__cwebAppBridge.getState().activeTurnId);
    turnDelay=30;
    const turn=t.turns.at(-1),block=page.locator(`[data-turn-id="${turn.id}"]`),workGroup=block.locator('.work-group').first();
    assert.equal(await page.locator('#contextUsage').isHidden(),true,'context usage stays hidden until an official context-window percentage exists');
    const tool1={id:'wg-tool-1',type:'commandExecution',command:'git status -sb',status:'inProgress',aggregatedOutput:''};
    turn.items.splice(1,0,tool1);await emit('item/started',{threadId:t.id,turnId:turn.id,item:tool1});
    assert.equal(await workGroup.evaluate(el=>el.open),false,'work group defaults to collapsed on live work item');
    const tool2={id:'wg-tool-2',type:'dynamicToolCall',namespace:'antigravity',tool:'read_file',status:'completed',arguments:{Path:'/tmp/demo.mjs'},result:{content:[{type:'text',text:'ok'}]}};
    const reason1={id:'wg-reason-1',type:'reasoning',summary:['Checking details'],content:[]};
    turn.items.splice(2,0,tool2,reason1);
    await emit('item/completed',{threadId:t.id,turnId:turn.id,item:{...tool1,status:'completed',exitCode:0}});
    await emit('item/started',{threadId:t.id,turnId:turn.id,item:tool2});await emit('item/completed',{threadId:t.id,turnId:turn.id,item:tool2});
    await emit('item/started',{threadId:t.id,turnId:turn.id,item:reason1});await emit('item/reasoning/summaryTextDelta',{threadId:t.id,turnId:turn.id,itemId:'wg-reason-1',delta:' more thinking'});
    assert.equal(await workGroup.evaluate(el=>el.open),false,'subsequent streamed items and deltas keep work group collapsed until user opens it');
    assert.equal(await workGroup.locator('.work-group-count').textContent(),'3 项');
    assert.equal(await workGroup.locator('.work-group-state').textContent(),'运行中','trailing work group in an active turn stays 运行中 between tool calls and during reasoning');
    await page.setViewportSize({width:390,height:844});
    assert.equal(await workGroup.locator('.work-group-count').isVisible(),true,'mobile viewport displays collapsed item count (3 项) cleanly');
    await page.setViewportSize({width:1440,height:900});
    // User explicitly clicks summary to open work group; verify all streamed items & deltas are intact without duplicates
    await workGroup.locator('.work-group-summary').click();
    assert.equal(await workGroup.evaluate(el=>el.open),true,'clicking summary opens work group when requested by user');
    assert.equal(await workGroup.locator('.work-group-items > .item').count(),3,'all 3 streamed items exist once without duplication');
    const wgReason=workGroup.locator('[data-item-id="wg-reason-1"]');
    await wgReason.locator('summary').click();
    assert.equal(await wgReason.locator('.reasoning-content').textContent(),'Checking details more thinking','deltas streamed while work-group was collapsed are preserved intact');
    // Top-level contextCompaction renders outside .work-group
    const compactItem={id:'wg-compact-1',type:'contextCompaction'};
    turn.items.splice(4,0,compactItem);
    await emit('item/started',{threadId:t.id,turnId:turn.id,item:compactItem});
    assert.equal(await block.locator(':scope > .context-compaction.item').count(),1,'contextCompaction renders at top level of turn-block outside work-group');
    await emit('item/completed',{threadId:t.id,turnId:turn.id,item:compactItem});
    await emit('thread/compacted',{threadId:t.id,turnId:turn.id});
    assert.match(await block.locator(':scope > .context-compaction.item .activity-title').textContent(),/上下文压缩完成/);
    assert.equal(await page.locator('#contextIndicator').isHidden(),false,'#contextIndicator briefly shows completion feedback');
    assert.equal(await page.locator('#contextIndicator').textContent(),'上下文压缩完成');
    await page.waitForFunction(()=>document.querySelector('#contextIndicator').classList.contains('hidden'),{},{timeout:5000});
    // Replayed notifications and another conversation must not revive the badge.
    await emit('item/completed',{threadId:t.id,turnId:turn.id,item:compactItem});
    await emit('thread/compacted',{threadId:t.id,turnId:turn.id});
    await emit('item/started',{threadId:'two',turnId:'other-turn',item:{id:'other-compact',type:'contextCompaction'}});
    await emit('item/completed',{threadId:'two',turnId:'other-turn',item:{id:'other-compact',type:'contextCompaction'}});
    await emit('item/completed',{threadId:t.id,turnId:'older-turn',item:{id:'older-compact',type:'contextCompaction'}});
    assert.equal(await page.locator('#contextIndicator').isHidden(),true,'replayed and foreign compactions do not flash completion');


    await emit('thread/tokenUsage/updated',{threadId:t.id,turnId:turn.id,tokenUsage:{last:{inputTokens:42180,outputTokens:620,totalTokens:42800},total:{inputTokens:42180,outputTokens:620,totalTokens:85000},modelContextWindow:1048576,estimated:false}});
    assert.equal(await page.locator('#contextUsage').isHidden(),false,'context usage becomes visible when official window percentage arrives');
    assert.equal(await page.locator('#contextUsagePercent').textContent(),'4%');
    assert.match(await page.locator('#contextUsageSummary').textContent(),/42,180/);
    const mdReply='已更新 [`external-agent-bridge.mjs`](file:///opt/agent-web/src/external-agent-bridge.mjs) 并对齐 **官方文档** [App Server](https://learn.chatgpt.com/docs/app-server) 与 `turn/steer`';
    turn.items[turn.items.length-1]={...turn.items.at(-1),text:mdReply};
    await emit('item/completed',{threadId:t.id,turnId:turn.id,item:turn.items.at(-1)});
    await emit('turn/completed',{threadId:t.id,turn:{id:turn.id,status:'completed',itemsView:'summary',items:[turn.items[0],compactItem,turn.items.at(-1)]}});
    await delay(400);
    assert.equal(await page.locator('#contextIndicator').isHidden(),true,'normal turn completion is not compaction completion');
    assert.equal(await workGroup.evaluate(el=>el.open),true,'turn completion and block reconciliation preserve user-expanded work group in current view');
    assert.equal(await workGroup.locator('.work-group-state').textContent(),'已完成','work group flips to 已完成 once the answer/turn completes');
    assert.equal(await page.locator('#contextUsage').isHidden(),false,'official Codex context usage stays visible after turn completion');
    assert.equal(await page.locator('#contextUsagePercent').textContent(),'4%');
    const agentBody=block.locator('.message.agent.item .message-body').last();
    assert.equal(await agentBody.locator('code.inline-file-ref').textContent(),'external-agent-bridge.mjs');
    assert.equal(await agentBody.locator('a.inline-link').getAttribute('href'),'https://learn.chatgpt.com/docs/app-server');
    assert.equal(await agentBody.locator('strong').textContent(),'官方文档');
    assert.equal((await agentBody.textContent()).includes('file:///opt/'),false,'raw file:// URL is hidden behind clean inline-file-ref');
    // Switching away to another thread and re-entering parity-ux starts with all work-groups collapsed by default!
    await page.locator('.thread[data-thread-id="one"] .thread-row-copy').click();await waitSelected('one');
    await page.locator('.thread[data-thread-id="parity-ux"] .thread-row-copy').click();await waitSelected(t.id);
    assert.equal(await block.locator('.work-group[open]').count(),0,'re-entering thread never auto-opens any work group');
    if(await block.locator('.history-items-load').count()){
      await block.locator('.history-items-toggle').click();await block.locator('.history-items-load').click();
      await block.locator('.history-items-placeholder').waitFor({state:'detached'});
    }
    assert.equal(await workGroup.evaluate(el=>el.open),false,'hydrated work group defaults to collapsed until the user opens it');await workGroup.locator('.work-group-summary').click();await workGroup.locator('.work-group-items > .item').first().waitFor();
    assert.equal(await workGroup.locator('.work-group-items > .item').count(),3,'user expansion after loading retains every original work item');

    // Switching to Antigravity before any Antigravity step runs hides Codex's #contextUsage; once official Antigravity step usage arrives, #contextUsage lights up live!
    await page.locator('#modelSelect').selectOption('agy/gemini-4-argon');
    assert.equal(await page.locator('#contextUsage').isHidden(),true,'#contextUsage hides when Antigravity has no official session step usage yet');
    const steersBefore=counters.steers,startsBefore=counters.starts;
    await page.locator('#prompt').fill('External turn 1');await page.locator('#prompt').press('Enter');
    await page.waitForFunction(()=>String(window.__cwebAppBridge.getState().activeTurnId||'').startsWith('turn-ext-'));
    const extTurn1=t.turns.at(-1);
    assert.equal(await page.locator('#composerMode').textContent(),'排队发送');
    assert.equal(await page.locator('#contextUsage').isHidden(),true,'#contextUsage remains hidden before Antigravity step 1 writes official tokens');
    await emit('thread/tokenUsage/updated',{threadId:t.id,turnId:extTurn1.id,tokenUsage:{last:{inputTokens:104858,outputTokens:512,totalTokens:105370},total:{inputTokens:104858,outputTokens:512,totalTokens:105370},modelContextWindow:1048576,estimated:false,engine:'agy',model:'agy/gemini-4-argon'}});
    assert.equal(await page.locator('#contextUsage').isHidden(),false,'Antigravity official context window bar becomes visible live during turn');
    assert.equal(await page.locator('#contextUsagePercent').textContent(),'10%');
    assert.match(await page.locator('#contextUsageSummary').textContent(),/104,858/);

    queueDelay=380;
    await page.locator('#prompt').fill('Draft with typo');await page.locator('#prompt').press('Enter');
    assert.equal(await page.locator('#prompt').inputValue(),'','external queue send clears #prompt on Frame 1 before POST /api/external-queue finishes');
    assert.equal(await page.locator('#deliveryStatus .queued-delivery-row').count(),1,'optimistic 排队中 row appears immediately on Frame 1');
    await delay(420);queueDelay=0;
    await page.waitForFunction(()=>document.querySelectorAll('#deliveryStatus .queued-delivery-row').length===1);
    assert.equal(counters.steers,steersBefore,'external mid-turn send must queue on server instead of calling turn/steer');
    assert.equal(counters.starts,startsBefore+1,'queued prompt waits for active external turn to finish');
    assert.equal(await page.locator('#prompt').inputValue(),'');

    // Verify 立即发送, 重新编辑, and 取消排队 are all visible and unclipped while a turn is running
    const btnMetrics=await page.evaluate(()=>{
      const container=document.getElementById('deliveryStatus').getBoundingClientRect();
      const sendNow=document.querySelector('#deliveryStatus .queue-send-now-button');
      const edit=document.querySelector('#deliveryStatus .queue-edit-button');
      const cancel=document.querySelector('#deliveryStatus .queue-cancel-button');
      const sr=sendNow.getBoundingClientRect(),er=edit.getBoundingClientRect(),cr=cancel.getBoundingClientRect();
      return{
        sendNowClipped:sendNow.scrollWidth>sendNow.clientWidth+1,
        editClipped:edit.scrollWidth>edit.clientWidth+1,
        cancelClipped:cancel.scrollWidth>cancel.clientWidth+1,
        sendNowInside:sr.left>=container.left-1&&sr.right<=container.right+1&&sr.width>=44,
        editInside:er.left>=container.left-1&&er.right<=container.right+1&&er.width>=44,
        cancelInside:cr.left>=container.left-1&&cr.right<=container.right+1&&cr.width>=44,
        sendNowText:sendNow.textContent,
        editText:edit.textContent,
        cancelText:cancel.textContent,
      };
    });
    assert.equal(btnMetrics.sendNowClipped,false,'立即发送 button text must never be clipped while running');
    assert.equal(btnMetrics.editClipped,false,'重新编辑 button text must never be clipped');
    assert.equal(btnMetrics.cancelClipped,false,'取消排队 button text must never be clipped');
    assert.equal(btnMetrics.sendNowInside,true,'立即发送 button fits completely inside #deliveryStatus while running');
    assert.equal(btnMetrics.editInside,true,'重新编辑 button fits completely inside #deliveryStatus');
    assert.equal(btnMetrics.cancelInside,true,'取消排队 button fits completely inside #deliveryStatus');
    assert.equal(btnMetrics.sendNowText,'立即发送');
    assert.equal(btnMetrics.editText,'重新编辑');
    assert.equal(btnMetrics.cancelText,'取消排队');

    // Verify threadCache, F5 page reload, and brand-new second device all preserve 排队中 while External turn 1 is still active
    const cacheConsistent=await page.evaluate((tid)=>{
      const s=window.__cwebAppBridge?.getState();
      const entry=s?.threadCache?.get(tid);
      if(!entry)return s?.externalPromptQueue?.get(tid)?.length===1;
      return (entry?.value?.thread?.externalQueue||entry?.value?.externalQueue||[]).length===1;
    },t.id);
    assert.equal(cacheConsistent,true,'state.threadCache never retains a stale empty externalQueue when prompts are queued');
    assert.match(await page.locator('.thread[data-thread-id="parity-ux"] .thread-meta').textContent(),/排队 1/);

    await page.reload({waitUntil:'domcontentloaded'});await waitSelected('one');
    assert.match(await page.locator('.thread[data-thread-id="parity-ux"] .thread-meta').textContent(),/排队 1/,'sidebar shows queued count after page reload');
    await page.locator('.thread[data-thread-id="parity-ux"] .thread-row-copy').click();await waitSelected(t.id);
    await page.waitForFunction(()=>document.querySelectorAll('#deliveryStatus .queued-delivery-row').length===1,null,{timeout:10000});
    assert.equal(await page.locator('#deliveryStatus .queued-delivery-badge').textContent(),'排队中','reloading page preserves 排队中 badge');
    assert.equal(await page.locator('#composerMode').textContent(),'排队发送','reloading active external turn keeps 排队发送 mode');

    // Direct restoreLastThread boot (real F5 inside parity-ux) + brand-new second device (empty cweb_last_thread)
    const directReloadDevice=await newContext({width:1280,height:800},{extraModels,lastThread:'parity-ux'});
    await directReloadDevice.page.goto(base,{waitUntil:'domcontentloaded'});
    await directReloadDevice.page.waitForFunction(()=>{const s=window.__cwebAppBridge?.getState();return s?.currentThread?.id==='parity-ux'&&!s.composerSelectionPending});
    await directReloadDevice.page.waitForFunction(()=>document.querySelectorAll('#deliveryStatus .queued-delivery-row').length===1,null,{timeout:10000});
    assert.equal(await directReloadDevice.page.locator('#deliveryStatus .queued-delivery-badge').textContent(),'排队中','direct F5 restoreLastThread preserves 排队中');
    await directReloadDevice.context.close();

    const secondDevice=await newContext({width:1280,height:800},{extraModels,lastThread:''});
    await secondDevice.page.goto(base,{waitUntil:'domcontentloaded'});
    await secondDevice.page.waitForFunction(()=>document.querySelectorAll('.thread[data-thread-id="parity-ux"]').length===1);
    assert.match(await secondDevice.page.locator('.thread[data-thread-id="parity-ux"] .thread-meta').textContent(),/排队 1/,'brand-new second device sidebar shows queued badge immediately');
    await secondDevice.page.locator('.thread[data-thread-id="parity-ux"] .thread-row-copy').click();
    await secondDevice.page.waitForFunction(()=>{const s=window.__cwebAppBridge?.getState();return s?.currentThread?.id==='parity-ux'&&!s.composerSelectionPending});
    assert.equal(await secondDevice.page.locator('#modelSelect').inputValue(),'agy/gemini-4-argon','second device follows active thread model');
    await secondDevice.page.waitForFunction(()=>document.querySelectorAll('#deliveryStatus .queued-delivery-row').length===1,null,{timeout:10000});

    // Click 重新编辑: withdraws from server queue across devices, restores text to #prompt, focuses #prompt for editing
    await page.locator('#deliveryStatus .queue-edit-button').click();
    await page.waitForFunction(()=>document.getElementById('prompt').value==='Draft with typo');
    assert.equal(await page.evaluate(()=>document.activeElement?.id),'prompt','clicking 重新编辑 focuses #prompt');
    await secondDevice.page.waitForFunction(()=>document.querySelectorAll('#deliveryStatus .queued-delivery-row').length===0,null,{timeout:10000});

    // Edit the restored draft and re-queue it, plus queue a second item to steer immediately via [立即发送] while running, and a third unwanted item to cancel
    await page.locator('#prompt').fill('Steer into active turn now');await page.locator('#prompt').press('Enter');
    await page.waitForFunction(()=>document.querySelectorAll('#deliveryStatus .queued-delivery-row').length===1);
    await page.locator('#deliveryStatus .queued-delivery-row').nth(0).locator('.queue-send-now-button').click();
    await page.waitForFunction(()=>document.querySelectorAll('#deliveryStatus .queued-delivery-row').length===0,null,{timeout:10000});
    assert.equal(await page.locator(`[data-turn-id="${extTurn1.id}"] .message.user.item`).count(),2,'clicking 立即发送 while running steers message directly into the active turn block');

    await page.locator('#prompt').fill('Queued external turn 2');await page.locator('#prompt').press('Enter');
    await page.waitForFunction(()=>document.querySelectorAll('#deliveryStatus .queued-delivery-row').length===1);
    await page.locator('#prompt').fill('Unwanted queued item');await page.locator('#prompt').press('Enter');
    await page.waitForFunction(()=>document.querySelectorAll('#deliveryStatus .queued-delivery-row').length===2);
    await page.locator('#deliveryStatus .queued-delivery-row').nth(1).locator('.queue-cancel-button').click();
    await page.waitForFunction(()=>document.querySelectorAll('#deliveryStatus .queued-delivery-row').length===1);
    assert.equal(await page.locator('#prompt').inputValue(),'','clicking 取消排队 discards that item without overwriting #prompt');

    const turnsBeforeComplete=t.turns.length;
    await emit('turn/completed',{threadId:t.id,turn:{id:extTurn1.id,status:'completed',items:extTurn1.items}});
    await page.waitForFunction(expected=>window.__cwebAppBridge.getState().currentThread?.turns?.length>=expected,turnsBeforeComplete+1,{timeout:10000});
    assert.equal(counters.starts,startsBefore+2,'edited queued prompt automatically dispatches on the server once active external turn completes');
    const extTurn2=t.turns.at(-1);
    assert.equal(extTurn2.items[0].content[0].text,'Queued external turn 2');
    await emit('turn/completed',{threadId:t.id,turn:{id:extTurn2.id,status:'completed',items:extTurn2.items}});
    await delay(250);
    assert.equal(await page.locator('#composerMode').isHidden(),true,'#composerMode (排队发送) hides immediately once external turn finishes');

    // Regression: stale localTurnId on an idle thread must NEVER trap composer in 排队发送 mode
    await page.evaluate(()=>{
      const s=window.__cwebAppBridge.getState();
      s.localTurnThreadId=s.currentThread.id;
      s.localTurnId='turn-ext-stale-999';
    });
    await page.reload({waitUntil:'domcontentloaded'});await waitSelected('one');
    await page.locator('.thread[data-thread-id="parity-ux"] .thread-row-copy').click();await waitSelected(t.id);
    assert.equal(await page.locator('#composerMode').isHidden(),true,'stale localTurnId never forces 排队发送 on an idle thread');
    assert.equal(await page.locator('#contextUsage').isHidden(),false,'reloading Antigravity thread hydrates official context window bar from thread/read');
    assert.equal(await page.locator('#contextUsagePercent').textContent(),'10%');
    await page.locator('#modelSelect').selectOption('agy/gpt-oss-120b');
    assert.equal(await page.locator('#contextUsage').isHidden(),true,'a different model must wait for its own upstream measurement');
    await page.locator('#modelSelect').selectOption('dsh/no-window');
    assert.equal(await page.locator('#contextUsage').isHidden(),true,'switching to Harness (no official context window) hides #contextUsage');
    await secondDevice.context.close();
    await page.locator('#modelSelect').selectOption('fixture-model');
    delete modelSettingsStore.scopes.default;delete modelSettingsStore.threads[t.id];
    assert.equal(await page.locator('#contextUsage').isHidden(),false,'switching back to Codex restores cached official context percentage');
    assert.equal(await page.locator('#contextUsagePercent').textContent(),'4%');

    // Verify paused queue retention on failed/stopped turn + [立即发送] dispatch on idle thread (desktop & mobile)
    await page.locator('#modelSelect').selectOption('agy/gemini-4-argon');
    const startsBeforePaused=counters.starts;
    await page.locator('#prompt').fill('External turn before interruption');await page.locator('#prompt').press('Enter');
    await page.waitForFunction(()=>String(window.__cwebAppBridge.getState().activeTurnId||'').startsWith('turn-ext-'));
    const failedTurn=t.turns.at(-1);
    await page.locator('#prompt').fill('Preserve queued message across failure & restart');await page.locator('#prompt').press('Enter');
    await page.waitForFunction(()=>document.querySelectorAll('#deliveryStatus .queued-delivery-row').length===1);
    await emit('turn/completed',{threadId:t.id,turn:{id:failedTurn.id,status:'failed',items:failedTurn.items}});
    await page.waitForFunction(()=>document.querySelectorAll('#deliveryStatus .queue-send-now-button').length===1,null,{timeout:10000});
    assert.equal(await page.locator('#deliveryStatus .queued-delivery-row').count(),1,'failed/interrupted turn must NEVER delete queuedPrompts');
    assert.equal(await page.locator('#deliveryStatus .queue-send-now-button').textContent(),'立即发送');
    await page.setViewportSize({width:390,height:844});
    const pausedMobileOverflow=await page.evaluate(()=>({
      docOverflow:document.documentElement.scrollWidth>innerWidth,
      sendNowClipped:(()=>{const b=document.querySelector('#deliveryStatus .queue-send-now-button');return b.scrollWidth>b.clientWidth+1})(),
    }));
    assert.equal(pausedMobileOverflow.docOverflow,false,'paused queue actions fit 390px mobile viewport without overflow');
    assert.equal(pausedMobileOverflow.sendNowClipped,false,'立即发送 button text is never clipped on mobile');
    await page.screenshot({path:path.join(out,'paused-queue-mobile.png')});
    await page.setViewportSize({width:1440,height:900});
    await page.locator('#deliveryStatus .queue-send-now-button').click();
    await page.waitForFunction(expected=>window.__cwebAppBridge.getState().currentThread?.turns?.length>=expected,t.turns.length,{timeout:10000});
    assert.equal(counters.starts,startsBeforePaused+2,'clicking 立即发送 dispatches queued prompt immediately on idle thread');
    await page.waitForFunction(()=>document.querySelectorAll('#deliveryStatus .queued-delivery-row').length===0);
    const resumedTurn=t.turns.at(-1);
    await emit('turn/completed',{threadId:t.id,turn:{id:resumedTurn.id,status:'completed',items:resumedTurn.items}});
    await delay(150);

    // Verify #accountUsageModal sub-tabs (All Channels overview + Codex Account & Usage) with zero overflow (desktop & mobile)
    const refreshesBeforeModal=counters.externalAuthRefreshes;
    await page.evaluate(()=>window.dispatchEvent(new Event('cweb:open-usage')));
    await page.locator('#accountUsageModal:not(.hidden)').waitFor();
    await page.waitForFunction(()=>Boolean(document.getElementById('codexTokenUsageSection')&&document.getElementById('multiPlatformUsageSection')),null,{timeout:10000});
    assert.ok(counters.externalAuthRefreshes>refreshesBeforeModal,'opening #accountUsageModal force-refreshes /api/external-auth?refresh=1');
    assert.equal(await page.locator('#agyTokenUsageSection').count(),0,'never renders non-API local log token section for Antigravity');
    assert.equal(await page.locator('#accountUsageModal .modal-card').evaluate(n=>n.scrollWidth<=n.clientWidth+1),true,'desktop overview tab has zero horizontal overflow');
    await page.locator('#ubTabCodex').click();
    await page.locator('#ubPanelCodex:not(.hidden)').waitFor();
    const modalText=await page.locator('#accountUsageModal').innerText();
    assert.equal(modalText.includes('[object '),false,'#accountUsageModal must never render [object HTMLTableRowElement]');
    assert.match(modalText,/344\.6 亿/,'34,464,864,043 renders intuitively as 344.6 亿');
    assert.match(modalText,/34,464,864,043/,'exact token count remains visible alongside compact scale');
    assert.match(modalText,/30\.42 亿/,'3,041,523,522 renders intuitively as 30.42 亿');
    assert.match(modalText,/23\.49 亿/,'2,349,279,759 renders intuitively as 23.49 亿');
    assert.match(modalText,/6,010 万/,'60,104,033 renders intuitively as 6,010 万');
    assert.ok((await page.locator('#codexTokenUsageSection .account-peak-badge').count())===1,'peak daily row displays 峰值 badge');
    const codexSectionTitles=await page.locator('#ubPanelCodex .account-usage-section-title').allTextContents();
    assert.deepEqual(codexSectionTitles,[
      'Codex 额度',
      '令牌用量（OpenAI Codex）',
    ],'#ubPanelCodex renders strictly official Codex sections only');
    assert.equal(await page.locator('#accountUsageModal .modal-card').evaluate(n=>n.scrollWidth<=n.clientWidth+1),true,'desktop codex tab has zero horizontal overflow');
    await page.screenshot({path:path.join(out,'account-usage-desktop.png')});
    await page.setViewportSize({width:390,height:844});
    await delay(150);
    assert.equal(await page.locator('#accountUsageModal .modal-card').evaluate(n=>n.scrollWidth<=n.clientWidth+1),true,'mobile usage modal has zero horizontal overflow');
    await page.screenshot({path:path.join(out,'account-usage-mobile.png')});
    const refreshesBeforeClick=counters.externalAuthRefreshes;
    await page.locator('#refreshAccountUsage').click();
    await delay(200);
    assert.ok(counters.externalAuthRefreshes>refreshesBeforeClick,'clicking 刷新 refreshes /api/external-auth?refresh=1');
    await page.locator('#closeAccountUsage').click();
    await page.setViewportSize({width:1440,height:900});

    await fixture.context.close();threads.delete(t.id);console.log('PASS parity UX: official-only context usage, manual work-group collapse, top-level compaction feedback, paused queue recovery, and 3-platform intuitive token usage');
  }
  }
  assert.deepEqual(errors,[]);console.log(JSON.stringify({counters,artifacts:out,pageErrors:errors}));
}catch(error){
  console.log(JSON.stringify({failure:error.message,pageErrors:errors,artifacts:out,counters,toasts:page?await page.evaluate(()=>window.__toastHistory):[],body:page?await page.locator('body').innerText().then(text=>text.slice(0,2500)).catch(()=>null):null}));
  if(page)await page.screenshot({path:path.join(out,'failure.png')}).catch(()=>{});
  throw error;
}finally{await browser.close();await new Promise(resolve=>server.close(resolve));}
