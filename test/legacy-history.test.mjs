import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { WebSocketServer } from 'ws';
import { LegacyHistoryReader } from '../src/legacy-history.mjs';
import { CodexAppServer } from '../src/codex-client.mjs';
import { ExternalAgentBridge } from '../src/external-agent-bridge.mjs';
import { readHistoryItems, retryableHistoryRead } from '../public/history-items.js';

const body = 'large output '.repeat(4096);
const legacyItems = [
  { type:'userMessage', id:'q', text:'<!-- CWEB_HANDOFF_START -->[前序轮次（由 fixture 提供）]hidden<!-- CWEB_HANDOFF_END -->visible' },
  { type:'commandExecution', id:'cmd', aggregatedOutput:body, command:'demo', status:'completed' },
  { type:'mcpToolCall', id:'tool', server:'demo', arguments:{ x:12 }, result:{ text:body } },
  { type:'agentMessage', id:'final', text:'ok' },
];

async function fixture(t, { maxBytes, stall, wrongTurn, old } = {}) {
  const server = new WebSocketServer({ port:0, host:'127.0.0.1' });
  await once(server, 'listening');
  const requests = [], turns = ['recent','target','older'].map(id => ({
    id, items:id === 'target' ? legacyItems : [{ type:'agentMessage', id:'other', text:'other turn' }],
  }));
  const serverUrl = 'ws://127.0.0.1:' + server.address().port;
  const reader = new LegacyHistoryReader({ maxBytes, deadlineMs:5_000 });
  const primary = new CodexAppServer({ transport:'websocket', serverUrl, experimental:true, maxLineBytes:2048, fullHistoryReader:reader });
  t.after(async () => {
    primary.close();
    await reader.close();
    for (const client of server.clients) client.terminate();
    await new Promise(resolve => server.close(resolve));
  });
  server.on('connection', socket => {
    socket.on('message', message => {
      const { id, method, params:p } = JSON.parse(message);
      if (id === undefined) return;
      requests.push({ method, ...p });
      const answer = result => socket.send(JSON.stringify({ id, result }));
      if (method === 'initialize') return answer({});
      if (method === 'thread/list') return answer({ data:['healthy'] });
      if (method === 'thread/read' && old) return answer({thread:{id:p.threadId,turns:p.includeTurns?turns:[]}});
      if (method === 'thread/turns/list' && !old) {
        const start = p.cursor ? Number(p.cursor.slice('opaque-'.length)) : 0;
        const end = start + p.limit;
        const full = p.itemsView === 'full';
        if (full && stall) return stall();
        const data = turns.slice(start,end).map(turn=>full ? (wrongTurn ? turns[0] : turn) : { id:turn.id,items:[] });
        return answer({ data, nextCursor:end < turns.length ? 'opaque-'+end : null });
      }
      socket.send(JSON.stringify({ id, error:{ code:-32601, message:method+' is not supported yet' } }));
    });
  });
  const params = { threadId:'native', turnId:'target', limit:2, sortDirection:'desc' };
  const read = (page = {}, options = {}) => reader.read({
    scope:'owner', serverUrl, experimental:true, compact:true, params:{ ...params, ...page }, ...options,
  });
  return { read, requests, primary, params };
}

test('background legacy hydration stops at the unsupported method; manual pages use a separate client and strip handoffs', async t => {
  const { primary, read, requests, params } = await fixture(t);
  const bridge = { readLedger:async()=>({externalTurns:[]}), getColdArchive:()=>({getTurn:()=>null}) };
  let isolated = 0;
  const items = (page = {}, deferLegacy = false) => ExternalAgentBridge.prototype.listMergedItems.call(bridge, {
    threadId:'public', stateDir:'fixture', codex:primary, params:{...params,...page}, deferLegacy,
    readLegacyItems:()=>{ isolated++; return read(page); },
  });
  assert.equal((await items({},true)).cwebHistoryDeferred,true);
  assert.equal(isolated,0);
  const first = await items();
  assert.equal(first.cwebItemCount,4);
  assert.deepEqual(first.data.map(row=>row.item.id),['final','tool']);
  assert.equal(first.data[1].item.result,undefined);
  assert.ok(first.data[1].item.cwebOutput.bytes>12000);
  const next = await items({cursor:first.nextCursor});
  assert.deepEqual(next.data.map(row=>row.item.id),['cmd','q']);
  assert.equal(next.data[1].item.text,'visible');
  assert.equal(next.data[0].item.aggregatedOutput,undefined);
  assert.equal(next.nextCursor,null);
  const output = await items({cursor:first.data[1].item.cwebOutput.cursor});
  assert.deepEqual(output.data.map(row=>row.item),[legacyItems[2]]);
  assert.equal(output.nextCursor,null);
  assert.deepEqual((await items({cursor:next.data[0].item.cwebOutput.cursor})).data[0].item,legacyItems[1]);
  assert.equal(requests.filter(r=>r.itemsView==='full').length,1);
  assert.ok(requests.every(r=>!['thread/read','thread/resume','turn/start'].includes(r.method)));
  const full = requests.find(r=>r.itemsView==='full');
  assert.equal(full.cursor,'opaque-1'); assert.equal(full.limit,1); assert.equal(full.threadId,'native');
  assert.deepEqual(await primary.request('thread/list'),{data:['healthy']});
  assert.equal(requests.filter(r=>r.method==='initialize').length,2);
});

test('byte cap disconnects only the isolated reader, with a non-retryable local error', async t => {
  const { primary, read, requests } = await fixture(t,{maxBytes:2048});
  await primary.start();
  await assert.rejects(read(),{status:413,code:'CWEB_HISTORY_TOO_LARGE'});
  assert.equal(primary.isReady(),true);
  assert.deepEqual(await primary.request('thread/list'),{data:['healthy']});
  assert.equal(requests.filter(r=>r.method==='initialize').length,2);
});

test('legacy reads reject changed turn ids, stale cursors and cross-scope reuse', async t => {
  const wrong = await fixture(t,{wrongTurn:true});
  await assert.rejects(wrong.read(),{code:'CWEB_HISTORY_CURSOR'});
  const { read,requests } = await fixture(t);
  const first = await read({sortDirection:'asc'},{compact:false});
  assert.deepEqual(first.data.map(r=>r.item),legacyItems.slice(0,2));
  await read({cursor:first.nextCursor,sortDirection:'asc'},{scope:'another'});
  assert.equal(requests.filter(r=>r.itemsView==='full').length,2);
  await assert.rejects(read({cursor:'cweb-output:other'},{scope:'another'}),{code:'CWEB_HISTORY_CURSOR'});
});

test('direct full-thread and bulk turn reads cannot disconnect the shared live socket', async t => {
  const {primary, requests}=await fixture(t,{old:true});
  const meta=()=>primary.request('thread/read',{threadId:'native',includeTurns:false});
  await meta();
  const generation=primary.generation;
  await assert.rejects(primary.request('thread/read',{threadId:'native',includeTurns:true}),
    {code:'CWEB_HISTORY_TOO_LARGE',status:413});
  assert.equal(primary.isReady(),true);
  assert.deepEqual(await meta(),{thread:{id:'native',turns:[]}});
  assert.equal(primary.generation,generation);
  assert.equal(requests.filter(r=>r.method==='initialize').length,2);
  const {primary:client}=await fixture(t);
  const read=limit=>client.request('thread/turns/list',{threadId:'native',itemsView:'full',limit});
  assert.equal((await read(1)).data[0].id,'recent');
  await assert.rejects(read(2),{code:'CWEB_HISTORY_TOO_LARGE',status:413});
  assert.equal(client.isReady(),true);
  await assert.rejects(client.request('thread/read',{threadId:'native',includeTurns:true}),
    error=>error.name==='CodexRpcError'&&error.rpc.code===-32601);
  assert.deepEqual(await client.request('thread/list'),{data:['healthy']});
});

test('canceling a blocked legacy fetch releases the reader without interrupting the primary', async t => {
  const started = Promise.withResolvers();
  const { read,primary } = await fixture(t,{stall:started.resolve});
  const controller = new AbortController();
  await primary.start();
  const pending = read({},{signal:controller.signal});
  await started.promise;
  controller.abort();
  await assert.rejects(pending,{code:'CODEX_RPC_ABORTED'});
  assert.equal(primary.isReady(),true);
});

test('a server without turns/list uses its isolated thread/read snapshot only once', async t=>{
  const {read,requests}=await fixture(t,{old:true});
  const first=await read();
  const second=await read({cursor:first.nextCursor});
  assert.equal(second.nextCursor,null);
  assert.equal(requests.filter(r=>r.method==='thread/read').length,1);
});

test('history reads do not retry a lost Codex connection or silently complete a deferred page',async()=>{
  const checkpoint={}, params={threadId:'thread',turnId:'turn',checkpoint,rows:p=>p.data,nextCursor:p=>p.nextCursor};
  const deferred=await readHistoryItems({...params,readPage:async()=>({data:[],cwebHistoryDeferred:true})});
  assert.ok(deferred.deferred); assert.ok(!checkpoint.complete);
  for(const code of ['CODEX_WEBSOCKET_DISCONNECTED','CWEB_HISTORY_TOO_LARGE','CWEB_HISTORY_READ_FAILED','CWEB_HISTORY_TIMEOUT']){
    let calls=0;
    await assert.rejects(readHistoryItems({...params,readPage:async()=>{
      calls++; throw Object.assign(Error('disconnected'),{code,status:503});
    }}),{code});
    assert.equal(calls,1);
  }
  assert.ok(retryableHistoryRead({status:503,code:'TEMPORARY_NETWORK_FAILURE'}));
});
