import fs from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import assert from 'node:assert/strict';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';

const publicRoot=fileURLToPath(new URL('../../public/',import.meta.url)).replace(/\/$/,'');
const out=await fs.mkdtemp(path.join(os.tmpdir(),'cweb-browser-regression-'));
const thread=(id,name)=>({id,name,cwd:`/fixture/workspaces/${id}`,createdAt:1700000000,updatedAt:1700000000,status:{type:'idle'},turns:[],ephemeral:false});
const threads=new Map([['one',thread('one','会话一')],['two',thread('two','会话二')]]);
const counters={forks:0,reverts:0,reviews:0,starts:0,steers:0,uploads:0,archives:0,restores:0,creates:0};
let contextPolicy={enabled:false,thresholdTokens:200000};
let failUpload=false,uploadDelay=30,turnDelay=30,partialReads=0,lastUploadWorkspace='';
let steerDelay=30,steerFailure=0;const steerRequests=[];
const fields={
  'thread/fork':['threadId','lastTurnId'], 'thread/revert':['threadId','beforeTurnId'], 'review/start':['threadId','target','delivery'],
  'thread/list':['limit','cursor','sortKey','sortDirection'], 'thread/read':['threadId','includeTurns'], 'thread/resume':['threadId'],
  'thread/turns/list':['threadId','cursor','limit','sortDirection'], 'thread/items/list':['threadId','turnId','cursor','limit','sortDirection'],
  'turn/start':['threadId','input','clientUserMessageId','model','effort','summary'], 'turn/steer':['threadId','input','clientUserMessageId','expectedTurnId'],
  'turn/interrupt':['threadId','turnId'], 'thread/start':['cwd','model'], 'thread/name/set':['threadId','name'],
  'thread/archive':['threadId'], 'thread/unarchive':['threadId'], 'thread/delete':['threadId'],
  'model/list':[], 'account/read':[], 'account/rateLimits/read':[], 'config/read':[], 'fs/createDirectory':['path'], 'fs/writeFile':['path','dataBase64'],
};
const methods={requests:Object.entries(fields).map(([method,parameterNames])=>({method,parameterNames,paramsSchema:{type:'object',properties:Object.fromEntries(parameterNames.map(key=>[key,{}]))}})),notifications:[],serverRequests:[],serverNotifications:[]};
const collection={id:'c-demo',name:'测试集合',status:'active',location:'remote',available:true,path:'/fixture/collections/c-demo',projectsPath:'/fixture/collections/c-demo/projects',projects:[{id:'p-demo',name:'workspace',path:'/fixture/collections/c-demo/projects/workspace'}]};
const server=http.createServer(async(req,res)=>{try{
  const url=new URL(req.url,'http://fixture');const target=path.join(publicRoot,url.pathname==='/'?'index.html':decodeURIComponent(url.pathname));
  if(!target.startsWith(publicRoot+path.sep))throw Error('path');
  const bytes=await fs.readFile(target);res.setHeader('content-type',target.endsWith('.js')?'text/javascript':target.endsWith('.css')?'text/css':target.endsWith('.png')?'image/png':'text/html');res.end(bytes);
}catch{res.statusCode=404;res.end('not found');}});
await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));const base=`http://127.0.0.1:${server.address().port}`;
const browser=await chromium.launch({executablePath:process.env.CWEB_CHROMIUM_PATH||undefined,args:['--no-sandbox']});
const errors=[];let page;
const delay=ms=>new Promise(resolve=>setTimeout(resolve,ms));
const waitSelected=id=>page.waitForFunction(id=>{const s=window.__cwebAppBridge?.getState();return s?.currentThread?.id===id&&!s.composerSelectionPending},id,{timeout:15000});
async function emit(method,params){if(method==='turn/completed'){const t=threads.get(params.threadId);const turn=t?.turns.find(v=>v.id===params.turn?.id);if(turn)turn.status=params.turn.status;t&&(t.status={type:'idle'});}await page.evaluate(({method,params})=>{for(const es of window.__fixtureEvents)if(!es.closed)es.onmessage?.({data:JSON.stringify({type:'notification',payload:{method,params}})})},{method,params});}
async function newContext(viewport={width:1440,height:900}){
  const context=await browser.newContext({viewport,locale:'zh-CN',hasTouch:true,colorScheme:'dark'});
  await context.addInitScript(()=>{
    localStorage.setItem('cweb_lang','zh');localStorage.setItem('cweb_theme','dark');localStorage.setItem('cweb_last_thread','one');
    window.__fixtureEvents=[];window.__toastHistory=[];
    document.addEventListener('DOMContentLoaded',()=>{new MutationObserver(records=>{for(const record of records)for(const node of record.addedNodes)window.__toastHistory.push(node.textContent)}).observe(document.getElementById('toastRegion'),{childList:true});});
    window.EventSource=class{constructor(url){this.url=url;this.closed=false;window.__fixtureEvents.push(this);setTimeout(()=>{if(!this.closed)this.onmessage?.({data:JSON.stringify({type:'connected',payload:{codexReady:true,runtimeBootId:'fixture-boot',runtimeStartedAt:1700000000000,pendingServerRequests:[],activePlans:[]}})})},50)}close(){this.closed=true}addEventListener(){}removeEventListener(){}};
  });
  const p=await context.newPage();p.on('pageerror',error=>errors.push(error.message));
  await p.route('**/api/**',async route=>{
    const request=route.request(),url=new URL(request.url());let payload;try{payload=request.postDataJSON()}catch{}
    let body={},status=200;
    if(url.pathname==='/api/session')body={authenticated:true,authRequired:false};
    else if(url.pathname==='/api/context-settings'){if(request.method()==='PUT')contextPolicy={...payload};body={...contextPolicy};}
    else if(url.pathname==='/api/meta')body={app:'codex-app-server-web',version:'fixture',status:'ready',workspace:'/fixture/workspaces',runtime:{bootId:'fixture-boot',startedAt:1700000000000},access:{profile:'full'},control:{webWriteEnabled:true,autonomousMode:false},schema:{version:'fixture',codexVersion:'fixture',clientRequests:Object.keys(fields).length,schemaDigest:'fixture-schema-digest'},capabilities:{experimentalApi:false,mcpAppsHost:false,fileUploads:{supported:true,sizeLimit:50*1024*1024,maxConcurrent:4}},collection:url.searchParams.has('collection')?collection:null};
    else if(url.pathname==='/api/methods')body=methods;
    else if(url.pathname==='/api/control')body={control:{webWriteEnabled:true,autonomousMode:false}};
    else if(url.pathname==='/api/collections'){const partial=partialReads>0;if(partialReads)partialReads--;body={root:'/fixture/collections',location:'remote',partial,capabilities:{supported:true},locations:[{id:'local',root:'/fixture/local',available:true},{id:'remote',root:'/fixture/collections',available:!partial}],collections:[{...collection,available:!partial}]};}
    else if(url.pathname==='/api/conversation-settings')body={root:'/fixture/conversations'};
    else if(url.pathname==='/api/conversations'&&request.method()==='POST'){counters.creates++;const id=`new-${counters.creates}`;const t=thread(id,'新会话');threads.set(id,t);body={result:{thread:t},conversation:{id,cwd:t.cwd,title:t.name}};}
    else if(url.pathname==='/api/attachments'){
      counters.uploads++;lastUploadWorkspace=decodeURIComponent(request.headers()['x-cweb-workspace']||'');await delay(uploadDelay);
      if(failUpload){failUpload=false;status=503;body={message:'Fixture upload failed'};}
      else body={attachment:{path:'/fixture/upload-'+counters.uploads+'.txt',bytes:32}};
    }
    else if(url.pathname==='/api/rpc'){
      const method=payload?.method,params=payload?.params||{},t=threads.get(params.threadId);
      if(method==='model/list')body={result:{data:[{id:'fixture-model',model:'fixture-model',displayName:'Fixture model',isDefault:true,supportedReasoningEfforts:[{reasoningEffort:'high',description:'high'}],defaultReasoningEffort:'high'}]}};
      else if(method==='thread/list')body={result:{data:[...threads.values()].filter(t=>Boolean(t.archived)===Boolean(params.archived))}};
      else if(method==='thread/read'||method==='thread/resume')body={result:{thread:t||thread(params.threadId||'one','会话')}};
      else if(method==='thread/turns/list')body={result:{data:[...(t?.turns||[])].reverse(),nextCursor:null}};
      else if(method==='thread/items/list')body={result:{data:t?.turns.find(turn=>turn.id===params.turnId)?.items||[],nextCursor:null}};
      else if(method==='config/read')body={result:{config:{model:'fixture-model',model_reasoning_effort:'high'}}};
      else if(method==='account/read')body={result:{account:{type:'chatgpt',email:'fixture@example.invalid'},requiresOpenaiAuth:false}};
      else if(method==='account/rateLimits/read')body={result:{rateLimits:null,rateLimitsByLimitId:null}};
      else if(method==='turn/start'){
        assert.equal(params.summary,await p.evaluate(()=>localStorage.getItem('cweb_show_reasoning_v1')!=='false')?'auto':undefined,'request summaries through the official field when enabled');
        counters.starts++;const id=`turn-${counters.starts}`;await delay(turnDelay);
        const turn={id,status:'inProgress',clientUserMessageId:params.clientUserMessageId||payload.clientRequestId,items:[{id:`user-${id}`,type:'userMessage',content:params.input},{id:`answer-${id}`,type:'agentMessage',text:'Fixture answer'}]};
        if(t){t.turns.push(turn);t.status={type:'active'};t.updatedAt=Math.floor(Date.now()/1000)}
        body={result:{turn:{...turn,status:'inProgress'}}};
      }else if(method==='turn/steer'){
        counters.steers++;steerRequests.push({...params,clientRequestId:payload.clientRequestId});await delay(steerDelay);
        if(steerFailure){status=steerFailure;steerFailure=0;body={message:'Fixture steering rejected'};}
        else body={result:{turnId:params.expectedTurnId}};
      }
      else if(method==='thread/fork'){counters.forks++;const fork={...t,id:'fork-'+counters.forks,name:'分支会话',turns:params.lastTurnId?t.turns.slice(0,t.turns.findIndex(v=>v.id===params.lastTurnId)+1):[...t.turns]};threads.set(fork.id,fork);body={result:{thread:fork}};}
      else if(method==='thread/revert'){counters.reverts++;const index=t.turns.findIndex(v=>v.id===params.beforeTurnId);assert.ok(index>=0);t.turns=t.turns.slice(0,index);body={result:{thread:t}};}
      else if(method==='review/start'){counters.reviews++;assert.equal(params.delivery,'inline');assert.equal(params.target.type,'uncommittedChanges');const turn={id:'review-'+counters.reviews,status:'inProgress',items:[{id:'review-entry',type:'enteredReviewMode',review:'Fixture review'}]};t.turns.push(turn);t.status={type:'active'};body={result:{turn,reviewThreadId:t.id}};}
      else if(method==='thread/name/set'){if(t)t.name=params.name;body={result:{}};}
      else if(method==='thread/archive'){counters.archives++;if(t)t.archived=true;body={result:{}};}
      else if(method==='thread/unarchive'){counters.restores++;if(t)t.archived=false;body={result:{}};}
      else if(method==='thread/delete'){threads.delete(params.threadId);body={result:{}};}
      else body={result:{}};
    }
    await route.fulfill({status,contentType:'application/json',body:JSON.stringify(body)});
  });
  return{context,page:p};
}
try{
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
      for(const id of ['showReasoning','earlyCompactionEnabled']){const box=await page.locator('#'+id).boundingBox();assert.ok(box.width>=44&&box.height>=44);}
      assert.equal(await page.locator('#showReasoning').getAttribute('role'),'switch');
      assert.equal(await page.locator('#appSettingsModal .modal-card').evaluate(el=>el.scrollWidth<=el.clientWidth),true);
      await page.waitForTimeout(200);
      await page.screenshot({path:path.join(out,'settings-'+name+'.png')});
    }
    await page.setViewportSize({width:1440,height:900});await page.locator('#themeSelect').selectOption('dark');
    assert.equal(await page.locator('#showReasoning').isChecked(),true);await page.locator('#showReasoning').uncheck();
    await page.locator('#earlyCompactionEnabled').check();await page.locator('#earlyCompactionThreshold').fill('200000');await page.locator('#saveContextSettings').click();
    await page.waitForFunction(()=>document.querySelector('#contextSettingsStatus').textContent.includes('已保存'));assert.deepEqual(contextPolicy,{enabled:true,thresholdTokens:200000});
    await page.locator('#closeAppSettings').click();assert.equal(await page.locator('[data-item-id="historical-reasoning"]').isVisible(),false);
    await page.reload({waitUntil:'domcontentloaded'});await waitSelected('one');await page.locator('.thread[data-thread-id="lifecycle"] .thread-row-copy').click();await waitSelected('lifecycle');
    await page.locator('#openAppSettings').click();await page.waitForFunction(()=>!document.querySelector('#saveContextSettings').disabled);
    assert.equal(await page.locator('#showReasoning').isChecked(),false);assert.equal(await page.locator('#earlyCompactionEnabled').isChecked(),true);
    await page.locator('#showReasoning').check();await page.locator('#earlyCompactionEnabled').uncheck();await page.locator('#saveContextSettings').click();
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
    assert.equal(await page.locator('[data-item-id="streaming-reasoning"]').isVisible(),false);
    await emit('item/reasoning/summaryTextDelta',{threadId:t.id,turnId:'external',itemId:'streaming-reasoning',summaryIndex:0,delta:'Live official reasoning'});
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
    }
    console.log('PASS lifecycle: old completion preserves newer work; terminal statuses and explicit zero duration settle');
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
    steerDelay=500;await page.locator('#prompt').fill('Old conversation steer');await page.locator('#prompt').press('Enter');await page.waitForFunction(()=>document.querySelector('#prompt').value==='');
    threads.get('one').turns[0].status='inProgress';threads.get('one').status={type:'active'};
    await page.locator('.thread[data-thread-id="two"] .thread-row-copy').click();await waitSelected('two');await page.locator('#prompt').fill('Other conversation draft');
    await page.waitForFunction(()=>{const s=window.__cwebAppBridge.getState();return s.currentThread?.id==='two'&&!s.steeringBusy&&!s.composerSelectionPending&&!document.querySelector('#send').disabled;});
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
  await page.setViewportSize({width:390,height:844});await delay(500);
  for(let attempt=0;attempt<2;attempt++){await page.locator('#menuToggle').click();assert.equal(await page.evaluate(()=>document.activeElement?.id),'sidebar');await page.keyboard.press('Tab');assert.notEqual(await page.evaluate(()=>document.activeElement?.id),'prompt');await page.keyboard.press('Escape');assert.equal(await page.evaluate(()=>document.activeElement?.id),'menuToggle');}console.log('PASS sidebar: reopening never focuses the search input, keyboard containment and focus restore remain intact');
  const mobile=await page.evaluate(()=>({overflow:document.documentElement.scrollWidth>innerWidth,controls:['send','attachButton','modelSelect','effortSelect','menuToggle'].map(id=>({id,height:document.getElementById(id).getBoundingClientRect().height}))}));assert.equal(mobile.overflow,false);for(const control of mobile.controls)assert.ok(control.height>=44,JSON.stringify(control));await page.screenshot({path:path.join(out,'mobile.png')});console.log('PASS phone: no horizontal overflow, controls >=44px');
  await page.locator('.composer-secondary-summary').click();assert.ok(await page.locator('#autoScrollToggle').isVisible());await page.locator('#autoScrollToggle').click();assert.equal(await page.locator('#autoScrollToggle').getAttribute('aria-pressed'),'false');await page.keyboard.press('Escape');assert.equal(await page.locator('#autoScrollToggle').isVisible(),false);console.log('PASS phone: secondary actions in a keyboard-accessible menu');
  for(const height of [568,320]){await page.setViewportSize({width:320,height});await delay(150);assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth>innerWidth),false);assert.ok(await page.locator('#send').isVisible());}console.log('PASS small phone: 320px and short viewport remain bounded');
  await page.setViewportSize({width:390,height:844});
  partialReads=1;await page.reload({waitUntil:'domcontentloaded'});await page.locator('.collections-state.warning').waitFor();assert.ok(!await page.locator('.collections-state.warning').textContent().then(text=>text.includes('离线')));await page.locator('.collections-state.warning').waitFor({state:'detached',timeout:15000});console.log('PASS collection list: automatic recovery, no false offline claim');
  await page.setViewportSize({width:1440,height:900});await delay(400);await page.locator('#homeButtonTop').click();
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
  await page.locator('#conversationActions').click();await page.locator('.action-dialog select').selectOption('fork');await submitDialog();
  await page.locator('.action-dialog h2').filter({hasText:'创建分支'}).waitFor();await submitDialog();
  await page.waitForFunction(()=>document.querySelector('#threadTitle')?.textContent==='分支会话');
  assert.equal(counters.forks,1);assert.ok(threads.get('one').turns.length>0);
  console.log('PASS official fork: independent conversation, original history unchanged');
  const removedTurnId=await page.locator('.turn-actions').last().evaluate(node=>node.closest('[data-turn-id]').dataset.turnId);
  await page.locator('.turn-actions').last().click();await page.locator('.action-dialog select').selectOption('revert');await submitDialog();
  await page.locator('.action-dialog p').filter({hasText:'不会撤销磁盘上的代码修改'}).waitFor();await submitDialog();
  await page.locator('.action-dialog').waitFor({state:'detached'});assert.equal(counters.reverts,1);
  assert.equal(await page.locator(`[data-turn-id="${removedTurnId}"]`).count(),0,'reverted history must disappear, not be merged back from the live DOM');
  await page.locator('#conversationActions').click();await page.locator('.action-dialog select').selectOption('review');await submitDialog();
  await page.locator('.action-dialog select').selectOption('uncommittedChanges');await submitDialog();
  await page.locator('.action-dialog h2').filter({hasText:'代码审查'}).waitFor();await submitDialog();
  await page.locator('.action-dialog').waitFor({state:'detached'});assert.equal(counters.reviews,1);
  console.log('PASS official revert and inline review: confirmation, native target, active-turn ownership');
  assert.deepEqual(errors,[]);console.log(JSON.stringify({counters,artifacts:out,pageErrors:errors}));await ui.context.close();
}catch(error){
  console.log(JSON.stringify({failure:error.message,pageErrors:errors,artifacts:out,counters,toasts:page?await page.evaluate(()=>window.__toastHistory):[],body:page?await page.locator('body').innerText().then(text=>text.slice(0,2500)).catch(()=>null):null}));
  if(page)await page.screenshot({path:path.join(out,'failure.png')}).catch(()=>{});
  throw error;
}finally{await browser.close();await new Promise(resolve=>server.close(resolve));}
