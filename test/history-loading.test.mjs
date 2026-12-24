import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { mergeTurnItems } from '../public/turn-items.js';
import { readHistoryItems } from '../public/history-items.js';

const app = fs.readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
function load(name, context) {
  Object.assign(context,{readHistoryItems,collectionScopeFromLocation:()=>({})});
  const start = app.indexOf(`async function ${name}(`);
  const end = app.indexOf('\n}\n', start) + 2;
  assert.ok(start >= 0 && end > start);
  vm.runInContext(app.slice(start, end), context);
}

test('automatic hydration reads one tail page, keeps ascending display order and reports incompleteness', async () => {
  const calls = [], context = vm.createContext({ HISTORY_ITEM_PAGE_SIZE: 32,
    officialHistoryPage: async (_method, params) => { calls.push(params); return { data: [{ id: 'last' }, { id: 'previous' }], nextCursor: 'more' }; },
    sealedHistoryItemRows: p => p.data, historyNextCursor: p => p.nextCursor });
  load('sealedReadTurnItems', context);
  const result = await context.sealedReadTurnItems('thread', 'turn', { maxPages: 1 });
  assert.equal(calls.length, 1); assert.equal(calls[0].sortDirection, 'desc');
  assert.deepEqual(Array.from(result.items, i => i.id), ['previous', 'last']); assert.equal(result.partial, true);
});

test('explicit work detail loading follows all official cursors without losing items', async () => {
  const calls = [], context = vm.createContext({ HISTORY_ITEM_PAGE_SIZE: 32,
    officialHistoryPage: async (_method, params) => { calls.push(params); return params.cursor ? { data: [{ id: 'first' }], nextCursor: null } : { data: [{ id: 'last' }], nextCursor: 'next' }; },
    sealedHistoryItemRows: p => p.data, historyNextCursor: p => p.nextCursor });
  load('sealedReadTurnItems', context);
  const result = await context.sealedReadTurnItems('thread', 'turn');
  assert.equal(calls.length, 2); assert.ok(calls.every(p => p.sortDirection === 'desc'));
  assert.deepEqual(Array.from(result.items, i => i.id), ['first', 'last']); assert.equal(result.partial, false);
});

test('explicit active-turn loading walks towards older items rather than chasing newly appended work', async () => {
  const calls=[],progress=[],context=vm.createContext({HISTORY_ITEM_PAGE_SIZE:32,
    officialHistoryPage:async(_method,params,options)=>{calls.push({params,options});if(params.sortDirection!=='desc')throw Error('would chase live tail');return params.cursor?{data:[{id:'original-input'}],nextCursor:null}:{data:[{id:'recent-work'}],nextCursor:'older'};},
    sealedHistoryItemRows:page=>page.data,historyNextCursor:page=>page.nextCursor});
  load('sealedReadTurnItems',context);const result=await context.sealedReadTurnItems('thread','turn',{onProgress:count=>progress.push(count)});
  assert.deepEqual(Array.from(result.items,item=>item.id),['original-input','recent-work']);assert.deepEqual(progress,[1,2]);assert.equal(result.partial,false);assert.ok(calls.every(call=>call.options.timeoutMs===12_000));
});

test('a stalled item page rejects within its per-page API budget instead of retaining an endless read', async () => {
  const budgets=[],context=vm.createContext({HISTORY_ITEM_PAGE_SIZE:32,officialHistoryPage:async(_method,_params,options)=>{budgets.push(options.timeoutMs);throw Object.assign(Error('deadline'),{code:'CWEB_HTTP_TIMEOUT'});},sealedHistoryItemRows:page=>page.data,historyNextCursor:page=>page.nextCursor});
  load('sealedReadTurnItems',context);await assert.rejects(context.sealedReadTurnItems('thread','turn'),{code:'CWEB_HTTP_TIMEOUT'});
  assert.deepEqual(budgets,[12000,20000,30000]);
});

test('authoritative summaries restore missing input and final text without discarding loaded work', () => {
  const context=vm.createContext({mergeTurnItems});vm.runInContext(app.split('\n').find(s=>s.startsWith('function mergePreservedTurn(')),context);
  const existing={id:'turn',itemsView:'summary',items:[{id:'tool',type:'commandExecution'},{id:'final',type:'agentMessage',text:'stale'}]},incoming={id:'turn',itemsView:'summary',status:'completed',items:[{id:'user',type:'userMessage'},{id:'final',type:'agentMessage',text:'official final'}]};
  const result=context.mergePreservedTurn(existing,incoming);assert.deepEqual(Array.from(result.items,item=>item.id),['user','tool','final']);assert.equal(result.items.at(-1).text,'official final');assert.equal(result.status,'completed');
});

test('terminal partial and empty snapshots preserve already loaded input and work records', () => {
  const context=vm.createContext({mergeTurnItems});vm.runInContext(app.split('\n').find(s=>s.startsWith('function mergePreservedTurn(')),context);
  const existing={id:'turn',itemsView:'full',items:[{id:'user',type:'userMessage'},{id:'work',type:'reasoning'},{id:'final',type:'agentMessage',text:'answer'}]};
  for(const itemsView of ['summary','notLoaded',undefined]){const merged=context.mergePreservedTurn(existing,{id:'turn',status:'completed',itemsView,items:[]});assert.deepEqual(Array.from(merged.items,item=>item.id),['user','work','final']);assert.equal(merged.status,'completed');}
});

test('fresh full snapshots remain authoritative rather than retaining removed items', () => {
  const context=vm.createContext({mergeTurnItems});vm.runInContext(app.split('\n').find(s=>s.startsWith('function mergePreservedTurn(')),context);
  const result=context.mergePreservedTurn({items:[{id:'removed'}],itemsView:'full'},{items:[{id:'current'}],itemsView:'full'});assert.deepEqual(Array.from(result.items,item=>item.id),['current']);
});

test('a partial recent page cannot move earlier commentary below the final answer', () => {
  const user={id:'user',type:'userMessage'},earlier={id:'earlier',type:'agentMessage',phase:'commentary',text:'Still checking'},final={id:'final',type:'agentMessage',phase:'final_answer',text:'Done'};
  for(const page of [[{id:'tool',type:'commandExecution'},final],[{id:'tool',type:'commandExecution'}]]){
    const turn={id:'turn',itemsView:'summary',status:'completed',items:[user,earlier,final]},state={currentThread:{id:'thread'},historyTurnItemsCache:new Map()};
    const context=vm.createContext({state,mergeTurnItems,sealedHistoryTurn:()=>turn,itemKey:i=>i.id,mergeLiveItemsIntoTurn:(_id,value)=>value,sealedHistoryTurnKey:()=>'',sealedRememberHydratedTurn(){},rememberThreadResponse(){},sealedReplaceTurnBlock(){},renderHistoryPager(){},sealedWatchHistoryBlocks(){}});
    const start=app.indexOf('function sealedApplyTurnItems('),end=app.indexOf('\n}\n',start)+2;vm.runInContext(app.slice(start,end),context);
    context.sealedApplyTurnItems('thread','turn',page,null,{partial:true,cache:false});
    assert.deepEqual(Array.from(turn.items,item=>item.id),['user','earlier','tool','final']);
  }
});

test('an answer-only summary anchors older unshared commentary before its answer', () => {
  const context=vm.createContext({mergeTurnItems});vm.runInContext(app.split('\n').find(s=>s.startsWith('function mergePreservedTurn(')),context);
  const result=context.mergePreservedTurn({itemsView:'summary',items:[{id:'user',type:'userMessage'},{id:'earlier',type:'agentMessage',text:'Still checking'}]},{status:'completed',itemsView:'summary',items:[{id:'final',type:'agentMessage',text:'Done'}]});
  assert.deepEqual(Array.from(result.items,item=>item.id),['user','earlier','final']);
});

test('conversation reconciliation detects a missing prompt, reordered messages and stale final text', () => {
  const streams=new Map([['a','stale']]),context=vm.createContext({isConversationMessage:item=>['userMessage','agentMessage'].includes(item.type),sealedHistorySummaryTurn:()=>false,getStreamText:id=>streams.get(id)||'',userContent:item=>({text:item.text||''})});
  const start=app.indexOf('function sealedConversationBlockStale('),end=app.indexOf('\n}\n',start)+2;vm.runInContext(app.slice(start,end),context);
  const node=id=>({dataset:{itemId:id},querySelector:()=>({textContent:'input'})}),turn={items:[{id:'u',type:'userMessage',text:'input'},{id:'a',type:'agentMessage',text:'final'}]};
  assert.equal(context.sealedConversationBlockStale({querySelectorAll:()=>[node('a')]},turn),true);
  assert.equal(context.sealedConversationBlockStale({querySelectorAll:()=>[node('a'),node('u')]},turn),true);
  assert.equal(context.sealedConversationBlockStale({querySelectorAll:()=>[node('u'),node('a')]},turn),true);
  streams.set('a','final');assert.equal(context.sealedConversationBlockStale({querySelectorAll:()=>[node('u'),node('a')]},turn),false);
});

test('detached item nodes cannot swallow new live updates after a turn block is replaced', () => {
  const detached={isConnected:false},connected={isConnected:true},state={liveItems:new Map([['old',detached],['new',connected]])},context=vm.createContext({state,$:()=>null});
  vm.runInContext(app.slice(app.indexOf('function findItem('),app.indexOf('function findLiveItemNode(')),context);
  assert.equal(context.findItem('old'),null);assert.equal(state.liveItems.has('old'),false);assert.equal(context.findItem('new'),connected);
});

test('a repeated history item id can only patch the turn named by the event', () => {
  const previous = { isConnected:true, closest:()=>({dataset:{turnId:'earlier'}}) }, current = { isConnected:true };
  const state = { liveItems:new Map([['item-1',previous]]) };
  const block = { querySelector:()=>current };
  const context = vm.createContext({state, CSS:{escape:s=>s}, $:()=>({querySelector:sel=>sel.includes('later')?block:null})});
  vm.runInContext(app.slice(app.indexOf('function findItem('),app.indexOf('function findLiveItemNode(')),context);
  assert.equal(context.findItem('item-1','later'),current);
  assert.equal(context.findItem('item-1','earlier'),previous);
  assert.equal(context.findItem('item-1','unloaded'),null);
});

test('a repeated cursor cannot create an unbounded read loop', async () => {
  let calls = 0; const context = vm.createContext({ HISTORY_ITEM_PAGE_SIZE: 32,
    officialHistoryPage: async () => { calls++; return { data: [], nextCursor: 'same' }; },
    sealedHistoryItemRows: p => p.data, historyNextCursor: p => p.nextCursor });
  load('sealedReadTurnItems', context);
  await assert.rejects(context.sealedReadTurnItems('thread', 'turn'),{code:'CWEB_HISTORY_CURSOR'}); assert.equal(calls, 2);
});

const readerOptions={threadId:'thread',turnId:'turn',rows:page=>page.data,nextCursor:page=>page.nextCursor};
test('a slow remote page retries the same cursor with smaller pages and does not duplicate completed pages',async()=>{
  const calls=[],checkpoint={},progress=[];let failed=false;
  const result=await readHistoryItems({...readerOptions,checkpoint,limit:8,onProgress:(n,p,d)=>progress.push({n,p,...d}),readPage:async(params,options)=>{
    calls.push({...params,timeoutMs:options.timeoutMs});
    if(!params.cursor)return{data:[{id:'last'}],nextCursor:'older'};
    if(!failed){failed=true;throw Object.assign(Error('timeout'),{code:'CWEB_HTTP_TIMEOUT'});}
    return{data:[{id:'first'}],nextCursor:null};
  }});
  assert.deepEqual(calls.map(p=>[p.cursor||null,p.limit,p.timeoutMs]),[[null,8,12000],['older',8,12000],['older',2,20000]]);
  assert.deepEqual(result.items.map(i=>i.id),['first','last']);assert.equal(result.partial,false);assert.ok(progress.some(p=>p.retrying&&p.n===1));
});

test('an exhausted page keeps its checkpoint and a later click resumes without refetching successful pages',async()=>{
  const checkpoint={},calls=[];let offline=true;
  const readPage=async params=>{calls.push(params.cursor||null);if(!params.cursor)return{data:[{id:'recent'}],nextCursor:{type:'opaque',value:'older'}};if(offline)throw Object.assign(Error('offline'),{status:503});return{data:[{id:'old'}],nextCursor:null}};
  await assert.rejects(readHistoryItems({...readerOptions,checkpoint,readPage}),{status:503});
  assert.equal(checkpoint.items.length,1);assert.equal(checkpoint.pages,1);assert.equal(checkpoint.complete,false);
  offline=false;const result=await readHistoryItems({...readerOptions,checkpoint,readPage});
  assert.equal(calls.filter(c=>c===null).length,1);assert.deepEqual(result.items.map(i=>i.id),['old','recent']);assert.equal(result.partial,false);
});

test('a bounded preview can resume the same snapshot for full loading',async()=>{
  const checkpoint={},calls=[],readPage=async params=>{calls.push(params.cursor||null);return params.cursor?{data:[{id:'first'}],nextCursor:null}:{data:[{id:'last'}],nextCursor:'older'}};
  assert.equal((await readHistoryItems({...readerOptions,checkpoint,readPage,maxPages:1})).partial,true);
  assert.deepEqual((await readHistoryItems({...readerOptions,checkpoint,readPage})).items.map(i=>i.id),['first','last']);assert.deepEqual(calls,[null,'older']);
});

test('navigation cancellation and non-transient failures are never retried',async()=>{
  for(const error of [Object.assign(Error('denied'),{status:403}),Object.assign(Error('cancelled'),{name:'AbortError'})]){
    let calls=0;await assert.rejects(readHistoryItems({...readerOptions,readPage:async()=>{calls++;throw error}}),error);assert.equal(calls,1);
  }
  const controller=new AbortController();let calls=0;await assert.rejects(readHistoryItems({...readerOptions,signal:controller.signal,readPage:async()=>{calls++;controller.abort();throw Object.assign(Error('network'),{status:503})}}));assert.equal(calls,1);
});

test('empty or malformed responses are not accepted as a successfully loaded history',async()=>{
  for(const value of [undefined,{}, {data:'truncated'}]){const checkpoint={};let calls=0;await assert.rejects(readHistoryItems({...readerOptions,checkpoint,readPage:async()=>{calls++;return value}}),{code:'CWEB_INVALID_RESPONSE'});assert.equal(calls,3);assert.equal(checkpoint.items.length,0);assert.notEqual(checkpoint.complete,true);}
});

test('a deadline during the response body is propagated, not swallowed as an empty successful RPC',async()=>{
  const context=vm.createContext({AbortController,DEFAULT_API_TIMEOUT_MS:45000,window:{setTimeout,clearTimeout},performance,collectionScopedPath:p=>p,runtimeClock:{observeResponse(){}},fetch:async(_path,{signal})=>({ok:true,status:200,json:()=>new Promise((_resolve,reject)=>signal.addEventListener('abort',()=>reject(signal.reason),{once:true}))})});
  load('api',context);await assert.rejects(context.api('/api/rpc',{timeoutMs:5}),{code:'CWEB_HTTP_TIMEOUT',status:504});
});

test('truncated JSON bodies report invalid responses instead of silently removing work records',async()=>{
  const context=vm.createContext({AbortController,DEFAULT_API_TIMEOUT_MS:45000,window:{setTimeout,clearTimeout},performance,collectionScopedPath:p=>p,runtimeClock:{observeResponse(){}},fetch:async()=>({ok:true,status:200,json:async()=>{throw SyntaxError('truncated')}})});
  load('api',context);await assert.rejects(context.api('/api/rpc'),{code:'CWEB_INVALID_RESPONSE',status:502});
});

test('completed official summaries stay lazy; only active or unloaded turns need a bounded preview', () => {
  const state = { activeTurnId: 'active', historyHydratedTurns: new Set() };
  const context = vm.createContext({ state, sealedHistoryTurnKey: (a, b) => `${a}:${b}`, sealedCachedTurnItems: () => null, sealedIsTerminalTurn: turn => turn.status === 'completed' });
  vm.runInContext(app.split('\n').find(s => s.startsWith('function sealedQuickTurnNeedsHydration(')), context);
  assert.equal(context.sealedQuickTurnNeedsHydration('thread', { id: 'done', itemsView: 'summary' }), false);
  assert.equal(context.sealedQuickTurnNeedsHydration('thread', { id: 'old', itemsView: 'notLoaded' }), true);
  assert.equal(context.sealedQuickTurnNeedsHydration('thread', { id: 'active', itemsView: 'summary' }), true);
  assert.equal(context.sealedQuickTurnNeedsHydration('thread', { id: 'missing', status: 'completed', itemsView: 'summary', items: [{ type: 'userMessage' }] }), true);
  assert.equal(context.sealedQuickTurnNeedsHydration('thread', { id: 'answer', status: 'completed', itemsView: 'summary', items: [{ type: 'agentMessage' }] }), false);
  state.historyHydratedTurns.add('thread:active');
  assert.equal(context.sealedQuickTurnNeedsHydration('thread', { id: 'active', itemsView: 'summary' }), false);
});

test('terminal preview merges do not consume live content before it is committed', () => {
  const state={liveTurnItems:new Map([['thread:turn',new Map([['answer',{id:'answer',type:'agentMessage',text:'好。'}]])]])};
  const context=vm.createContext({state,mergeTurnItems,liveTurnKey:(a,b)=>`${a}:${b}`,statusKey:v=>v,SEALED_TERMINAL_TURN_STATUSES:new Set(['completed']),sealedHistorySummaryTurn:()=>true,forgetLiveTurnItems(){throw Error('preview must not consume live items')}});
  vm.runInContext(app.split('\n').find(s=>s.startsWith('function mergeLiveItemsIntoTurn(')),context);
  const terminal={id:'turn',status:'completed',itemsView:'notLoaded',items:[]};
  assert.equal(context.mergeLiveItemsIntoTurn('thread',terminal).items[0].text,'好。');
  assert.equal(context.mergeLiveItemsIntoTurn('thread',terminal).items[0].text,'好。');
});

test('a new item invalidates both the cached history and the hydrated marker', () => {
  const state={historyTurnItemsCache:new Map([['thread:turn',[]]]),historyHydratedTurns:new Set(['thread:turn']),historyTurnItemVersions:new Map()};
  const context=vm.createContext({state,MAX_HISTORY_ITEM_VERSIONS:512,sealedHistoryTurnKey:(a,b)=>`${a}:${b}`,sealedHistoryTurnVersion:()=>0});
  vm.runInContext(app.split('\n').find(s=>s.startsWith('function sealedInvalidateTurnItemCache(')),context);
  context.sealedInvalidateTurnItemCache('thread','turn');
  assert.equal(state.historyHydratedTurns.has('thread:turn'),false);
  assert.equal(state.historyTurnItemsCache.has('thread:turn'),false);
});

test('terminal delivery reconciliation renders the preserved turn, not an empty status snapshot', async () => {
  const attempt={threadId:'thread',sentAt:Date.now(),startedIds:new Set(),knownTurnIds:new Set(),clientUserMessageId:'client'};
  const current={id:'turn',status:'completed',itemsView:'summary',items:[{id:'answer',type:'agentMessage',text:'好。'}]};
  const state={pendingSubmission:attempt,deliveryReconcileInFlight:false,currentThread:{id:'thread',turns:[current]},fullHistoryMode:false};
  const rendered=[],forgottenPlans=[],context=vm.createContext({state,Date,DELIVERY_CONFIRM_TIMEOUT_MS:60000,hasRequest:()=>true,rpc:async()=>({data:[{id:'turn',status:'completed',itemsView:'notLoaded',items:[]}]}),findPendingSubmissionTurn:page=>page.data[0],mergeCompletedTurn(){},mergeLiveItemsIntoTurn:(_id,t)=>t,turnIsActiveForDelivery:()=>false,adoptPendingTurnBlock(){},observeTurnCompleted(){},confirmWebSubmission(){state.pendingSubmission=null},forgetOfficialPlan:id=>forgottenPlans.push(id),sealedHistoryTurn:()=>current,sealedReplaceTurnBlock:(turn,opts)=>rendered.push({turn,opts}),sealedHydrateQuickHistory:async()=>{},renderThreads(){},updateStatus(){},historyPageRows:p=>p.data,schedulePendingReconciliation(){},console});
  vm.runInContext(app.split('\n').find(s=>s.startsWith('function sameThread(')),context);
  vm.runInContext(app.split('\n').find(s=>s.startsWith('async function reconcilePendingSubmission(')),context);
  await context.reconcilePendingSubmission(attempt);
  assert.deepEqual(forgottenPlans,['turn']);
  assert.equal(rendered[0].turn.items[0].text,'好。');assert.equal(rendered[0].opts.preserveOptimistic,true);
});

test('live updates do not mislabel incomplete official history as fully loaded', () => {
  const state = { liveTurnItems: new Map([['thread:turn', new Map([['live', { id: 'live', type: 'reasoning', summary: ['live summary'] }]])]]) };
  const context = vm.createContext({ state, mergeTurnItems, liveTurnKey: (a, b) => `${a}:${b}`, statusKey: v => v, SEALED_TERMINAL_TURN_STATUSES: new Set(),
    sealedHistorySummaryTurn: turn => ['notLoaded', 'summary'].includes(turn.itemsView) });
  vm.runInContext(app.split('\n').find(s => s.startsWith('function mergeLiveItemsIntoTurn(')), context);
  const turn = { id: 'turn', status: 'inProgress', items: [{ id: 'user', type: 'userMessage' }] };
  for (const view of ['notLoaded', 'summary', 'full']) {
    const merged = context.mergeLiveItemsIntoTurn('thread', { ...turn, itemsView: view });
    assert.equal(merged.itemsView, view === 'full' ? 'full' : 'summary');
    assert.equal(merged.items.length, 2);
  }
});

test('a terminal answer-only snapshot retains the earlier live user input before the answer', () => {
  const user = { id: 'user', type: 'userMessage' }, answer = { id: 'answer', type: 'agentMessage', text: 'answer' };
  const state = { liveTurnItems: new Map([['thread:turn', new Map([['user', user], ['answer', answer]])]]) };
  const context = vm.createContext({ state, mergeTurnItems, liveTurnKey: (a, b) => `${a}:${b}`, statusKey: v => v,
    SEALED_TERMINAL_TURN_STATUSES: new Set(['completed']), sealedHistorySummaryTurn: () => false, forgetLiveTurnItems() {} });
  vm.runInContext(app.split('\n').find(s => s.startsWith('function mergeLiveItemsIntoTurn(')), context);
  const merged = context.mergeLiveItemsIntoTurn('thread', { id: 'turn', status: 'completed', items: [answer] });
  assert.deepEqual(Array.from(merged.items, item => item.id), ['user', 'answer']);
});

test('navigation placeholders preserve local steering ownership until authoritative history arrives', () => {
  let marker={threadId:'thread',turnId:'active'};
  const state={},context=vm.createContext({state,readLocalTurnMarker:()=>marker,
    forgetLocalTurn:()=>{marker=null},activeTurnRecord:turn=>turn.status==='inProgress'});
  vm.runInContext(app.split('\n').find(line=>line.startsWith('function localTurnForThread(')),context);
  assert.equal(context.localTurnForThread({id:'thread',turns:[],cwebHistoryPending:true}),null);
  assert.ok(marker,'an empty loading surface is not proof that work ended');
  assert.equal(context.localTurnForThread({id:'thread',turns:[{id:'active',status:'inProgress'}]}),'active');
  assert.equal(context.localTurnForThread({id:'thread',turns:[{id:'active',status:'completed'}]}),null);
  assert.equal(marker,null,'authoritative completion still releases ownership');
});
