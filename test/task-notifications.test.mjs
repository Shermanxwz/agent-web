import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import https from 'node:https';
import { EventEmitter } from 'node:events';
import { generateVAPIDKeys } from 'web-push';
import { createECDH,randomBytes } from 'node:crypto';
import { PushStore,pushDeviceId,terminalPushStatus,approvalPushStatus,PUSH_TTL,PUSH_RETENTION,pushLocation } from '../src/push-store.mjs';
import { PushService } from '../src/push-service.mjs';
import { validateSubscription,publicPushAddress,sendBrowserPush } from '../src/push-transport.mjs';

function subscription(suffix='one') {const dh=createECDH('prime256v1');dh.generateKeys();return{endpoint:'https://fcm.googleapis.com/fcm/send/'+suffix,keys:{p256dh:dh.getPublicKey().toString('base64url'),auth:randomBytes(16).toString('base64url')}};}
function setup(t) {const dir=fs.mkdtempSync(path.join(os.tmpdir(),'cweb-push-'));let now=Date.now();const store=new PushStore(dir,{now:()=>now});t.after(()=>{try{store.close()}catch{}fs.rmSync(dir,{recursive:true,force:true});});return{store,dir,advance:ms=>now+=ms};}
const end=(status='completed',extra={})=>({method:'turn/completed',params:{threadId:'one',turn:{id:'turn-1',status,...extra}}});
const start={method:'turn/started',params:{threadId:'one',turn:{id:'turn-1'}}};

test('subscriptions use browser-owned endpoints and valid encryption keys',()=>{
  const s=subscription();assert.deepEqual(validateSubscription(s),s);
  for(const endpoint of ['http://fcm.googleapis.com/x','https://127.0.0.1/','https://fcm.googleapis.com.evil.test/x','https://fcm.googleapis.com:8443/x',Object.assign(new URL('https://fcm.googleapis.com/x'), { username: 'user', password: 'test' }).href,'https://localhost/x','https://10.0.0.1/x'])assert.throws(()=>validateSubscription({...s,endpoint}));
  assert.throws(()=>validateSubscription({...s,keys:{...s.keys,p256dh:'a'.repeat(87)}}));
  const v4 = (...parts) => parts.join('.');
  const v6 = (...parts) => parts.map(n => n.toString(16)).join(':');
  for (const address of [
    '127.0.0.1', '10.1.0.1', '172.31.0.1', '192.168.0.2', v4(169, 254, 0, 1), v4(100, 64, 0, 1),
    '::1', v6(0, 0, 0, 0, 0, 0xffff, 0x7f00, 1), 'fc00::1', 'fe80::1', '2001:db8::1', v6(0x2002, 0x7f00, 1, 0, 0, 0, 0, 0),
  ]) assert.equal(publicPushAddress(address), false, address);
  // Exercise global unicast classification without making network requests.
  for (const address of [v4(11, 0, 0, 1), v4(126, 0, 0, 1), v6(0x2601, 0, 0, 0, 0, 0, 0, 1)]) {
    assert.equal(publicPushAddress(address), true, address);
  }
});

test('only real root turn completion/failure produces a notification',()=>{
  assert.equal(terminalPushStatus(end()),'completed');assert.equal(terminalPushStatus(end('failed')),'failed');
  for(const status of ['interrupted','cancelled','inProgress',''])assert.equal(terminalPushStatus(end(status)),null);
  for(const extra of [{isAuthFlowTurn:true},{willRetry:true},{rootTurnId:'parent'}])assert.equal(terminalPushStatus(end('completed',extra)),null);
  for(const method of ['item/completed','thread/compacted','turn/plan/updated','error'])assert.equal(terminalPushStatus({...end(),method}),null);
});

for(const engine of ['codex','agy','dsh'])test(`${engine}: dedupe, foreground device ACK, other device delivery and no reply text`,async t=>{
  const {store,advance}=setup(t),one=store.subscribe(subscription('one')),two=store.subscribe(subscription('two'));
  store.watch('collection-A','one','My project',engine);store.observe(start,'collection-A');
  const event=store.observe(end(),'collection-A');assert.ok(event);
  assert.equal(store.observe(end(),'collection-A'),null);
  assert.equal(store.acknowledge(event.id,one),true);advance(2100);
  assert.equal(store.acknowledge(event.id,two),false,'late acknowledgments cannot hide a push');
  const sent=[];const service=new PushService({store,origin:'https://codex.example',send:async(s,p)=>sent.push(p)});
  await service.tick();assert.equal(sent.length,1);assert.equal(sent[0].title,'My project');assert.equal(sent[0].body,'本轮已完成');
  assert.match(sent[0].url,/collection=collection-A/);assert.match(sent[0].url,/notificationThread=one/);
  assert.equal(store.active().length,0);await service.tick();assert.equal(sent.length,1);
});

test('restart preserves queue, VAPID identity, subscriptions, event uniqueness and scope',async t=>{
  const h=setup(t);const id=h.store.subscribe(subscription());const keys=h.store.keys();h.store.watch('a','one','Project','codex');h.store.observe(start,'a');
  assert.equal(h.store.observe(end(),'b'),null);
  h.store.observe(end(),'a');h.store.close();
  const reopened=new PushStore(h.dir,{now:()=>Date.now()+3000});t.after(()=>reopened.close());
  assert.deepEqual(reopened.keys(),keys);assert.ok(reopened.device(id));
  assert.equal(reopened.next().length,1);assert.equal(reopened.observe(end(),'a'),null);
});

test('first enable never replays older events and reenabling starts fresh',t=>{
  const {store,advance}=setup(t);store.watch('','one');store.observe(end());advance(5);
  const s=subscription(),id=store.subscribe(s);assert.equal(store.next().length,0);
  store.observe(end('failed',{id:'turn-2'}));store.remove(id);advance(5);store.subscribe(s);advance(3000);
  assert.equal(store.next().length,0);
});

test('transport errors retry, 410 removes invalid subscriptions, and queue expires after 24h',async t=>{
  const {store,advance}=setup(t);const id=store.subscribe(subscription());store.watch('','one');store.observe(end());advance(2100);
  let calls=0;const service=new PushService({store,origin:'https://codex.example',send:async()=>{calls++;throw Object.assign(new Error('private endpoint never logged'),{statusCode:calls===1?503:410});}});
  await service.tick();assert.equal(calls,1);assert.ok(store.device(id));advance(10_001);await service.tick();assert.equal(calls,2);assert.equal(store.device(id),undefined);
  store.subscribe(subscription('new'));store.observe(end('failed',{id:'turn-2'}));advance(PUSH_TTL+1);store.prune();assert.equal(store.next().length,0);
  advance(PUSH_RETENTION);store.prune();assert.deepEqual(store.stream(0).events,[]);
  const walFile=path.join(path.dirname(store.db.location()),'task-notifications.sqlite-wal');
  assert.ok(!fs.existsSync(walFile) || fs.statSync(walFile).size===0,'prune should checkpoint and truncate WAL');
});

test('manual test is rate limited and bypasses foreground suppression',async t=>{
  const {store}=setup(t);const id=store.subscribe(subscription());store.test(id);assert.throws(()=>store.test(id),{status:429});assert.equal(store.next().length,1);
});

test('visible alerts use high urgency and HTTP acceptance remains distinct from device receipt',async t=>{
  let headers;
  t.mock.method(https,'request',(endpoint,options,callback)=>{
    headers=options.headers;const request=new EventEmitter();
    request.end=body=>{assert.ok(Buffer.isBuffer(body));const response=new EventEmitter();response.statusCode=201;response.resume=()=>{};callback(response);queueMicrotask(()=>response.emit('end'));};
    return request;
  });
  const response=await sendBrowserPush(subscription(),{title:'Task'},{vapidDetails:{subject:'https://codex.example',...generateVAPIDKeys()}});
  assert.equal(headers.Urgency,'high');assert.deepEqual(response,{statusCode:201});
});

test('device receipts are scoped, expire, survive restart and cannot downgrade display results',async t=>{
  const {store,dir,advance}=setup(t),one=store.subscribe(subscription()),two=store.subscribe(subscription('two'));
  const event=store.test(one);const base={event:event.id,device:one,token:store.receiptToken(event.id,one)};
  assert.equal(store.receipt({...base,phase:'received'}),false,'unsent event cannot be acknowledged');
  store.claim(event.id,one);store.result(event.id,one,'sent');
  assert.equal(store.lastTest(one).receipt,null,'FCM acceptance is not a device receipt');
  assert.equal(store.receipt({...base,token:'x',phase:'received'}),false);
  assert.equal(store.receipt({...base,device:two,phase:'received'}),false);
  assert.equal(store.receipt({...base,phase:'arbitrary'}),false);
  assert.equal(store.receipt({...base,phase:'received'}),true);
  assert.equal(store.receipt({...base,phase:'shown'}),true);
  assert.equal(store.receipt({...base,phase:'received'}),true);
  assert.equal(store.lastTest(one).receipt,'shown');assert.equal(store.lastTest(two),null);
  const reopened=new PushStore(dir);assert.equal(reopened.lastTest(one).receipt,'shown');reopened.close();
  advance(PUSH_TTL+1);assert.equal(store.receipt({...base,phase:'shown'}),false);
  store.remove(one);assert.equal(store.db.prepare('SELECT count(*) AS n FROM receipts').get().n,0);
});

test('worker reports receipt and display failure without depending on login or a working return network',async()=>{
  for(const mode of ['ok','display-failure','network-failure']){
    const handlers={},reports=[];let shown=0;
    const self={location:{origin:'https://codex.example'},addEventListener:(type,fn)=>handlers[type]=fn,registration:{showNotification:async()=>{shown++;if(mode==='display-failure')throw Error('blocked');}}};
    vm.runInNewContext(fs.readFileSync(new URL('../public/notifications-sw.js',import.meta.url),'utf8'),{self,URL,AbortSignal,fetch:async(url,options)=>{assert.equal(url,'/api/push/receipt');assert.equal(options.credentials,'omit');reports.push(JSON.parse(options.body).phase);if(mode==='network-failure')throw Error('offline');}});
    let done;handlers.push({data:{json:()=>({receipt:{event:'e',device:'d',token:'t'}})},waitUntil:p=>done=p});await done;
    assert.equal(shown,1);assert.deepEqual(reports,['received',mode==='display-failure'?'failed':'shown']);
  }
});

test('remote durable cursor skips historical backlog, catches up while closed and deduplicates replay',async t=>{
  const {store,advance}=setup(t);store.subscribe(subscription());const calls=[],sent=[],event={id:'remote-event',scope:'remote-col',thread:'one',turn:'t1',name:'Remote',status:'completed',created:store.now()};
  const service=new PushService({store,origin:'https://codex.example',remote:{requestBackend:async path=>{calls.push(path);return calls.length===1?{cursor:10,events:[]}:{cursor:11,events:[event]};}},send:async(s,p)=>sent.push(p)});
  await service.pollRemote();assert.match(calls[0],/after=0&since=/);await service.pollRemote();assert.match(calls[1],/after=10/);await service.pollRemote();advance(2100);await service.tick();assert.equal(sent.length,1);assert.equal(store.get('remoteCursor').cursor,11);
});

test('Service Worker always displays push, rejects foreign click URLs and never caches chat',async()=>{
  const handlers={},shown=[],opened=[];const self={location:{origin:'https://codex.example'},addEventListener:(type,fn)=>handlers[type]=fn,registration:{showNotification:async(...args)=>shown.push(args)},clients:{matchAll:async()=>[],openWindow:async url=>opened.push(url)}};
  vm.runInNewContext(fs.readFileSync(new URL('../public/notifications-sw.js',import.meta.url),'utf8'),{self,URL});
  let done;handlers.push({data:{json:()=>({title:'Task',url:'https://evil.test/'})},waitUntil:p=>done=p});await done;
  assert.equal(shown[0][1].data.url,'/');assert.equal(handlers.fetch,undefined);
  handlers.notificationclick({notification:{close(){},data:{url:pushLocation('remote','one')}},waitUntil:p=>done=p});await done;assert.match(opened[0],/collection=remote/);
  handlers.notificationclick({notification:{close(){},data:{url:'https://evil.test'}},waitUntil:p=>done=p});await done;assert.equal(opened.length,1);
});

test('Service Worker reuses existing same-scope tab via in-place message ACK before opening a new window',async()=>{
  const handlers={},opened=[],focused=[],posted=[],navigated=[];
  const existingClient={
    url:'https://codex.example/#gemini',
    focus:async()=>{focused.push('existing')},
    postMessage:(msg,transfer)=>{
      posted.push(msg);
      transfer?.[0]?.postMessage({ok:true});
      transfer?.[0]?.close?.();
    },
    navigate:async url=>{navigated.push(url)},
  };
  const self={
    location:{origin:'https://codex.example'},
    addEventListener:(type,fn)=>handlers[type]=fn,
    registration:{showNotification:async()=>{}},
    clients:{matchAll:async()=>[existingClient],openWindow:async url=>opened.push(url)},
  };
  vm.runInNewContext(fs.readFileSync(new URL('../public/notifications-sw.js',import.meta.url),'utf8'),{self,URL,MessageChannel,setTimeout,clearTimeout});
  let done;
  handlers.notificationclick({notification:{close(){},data:{url:'/?notificationThread=01a08ca0-test'}},waitUntil:p=>done=p});
  await done;
  assert.deepEqual(focused,['existing']);
  assert.equal(posted.length,1);
  assert.equal(posted[0].type,'cweb:notification-navigate');
  assert.equal(posted[0].thread,'01a08ca0-test');
  assert.equal(navigated.length,0);
  assert.equal(opened.length,0);

  // Different collection scope must NOT hijack the root tab; opens its own window.
  handlers.notificationclick({notification:{close(){},data:{url:pushLocation('remote','one')}},waitUntil:p=>done=p});
  await done;
  assert.equal(opened.length,1);
  assert.match(opened[0],/collection=remote/);
});


test('remote first poll includes turns finishing between subscription and initial relay handshake',async t=>{
  const {store,advance}=setup(t);store.subscribe(subscription());advance(1000);
  const event={id:'during-handshake',scope:'remote',thread:'one',turn:'t1',name:'Remote',status:'completed',created:store.now()};
  const sent=[],service=new PushService({store,origin:'https://codex.example',remote:{requestBackend:async url=>{assert.match(url,/after=0&since=/);return{cursor:1,events:[event]};}},send:async(s,p)=>sent.push(p)});
  await service.pollRemote();service.remote=null;advance(2100);await service.tick();assert.equal(sent.length,1);
});

test('interactive approval and confirmation requests trigger approval pushes, relay remotely, and cancel if resolved early',async t=>{
  for(const method of [
    'item/commandExecution/requestApproval',
    'item/fileChange/requestApproval',
    'item/permissions/requestApproval',
    'item/tool/requestUserInput',
    'mcpServer/elicitation/request',
    'applyPatchApproval',
    'execCommandApproval',
  ]){
    assert.equal(approvalPushStatus({method}),'approval',method);
  }
  for(const method of ['account/chatgptAuthTokens/refresh','attestation/generate','currentTime/read','item/tool/call']){
    assert.equal(approvalPushStatus({method}),null,method);
  }

  const {store,advance}=setup(t);
  store.subscribe(subscription('dev-1'));
  store.watch('collection-A','one','My project','dsh');
  store.observe(start,'collection-A');

  const req1={id:'req-1',method:'item/commandExecution/requestApproval',params:{threadId:'one',turnId:'turn-1',command:'rm -rf /tmp/x'}};
  const req2={id:'req-2',method:'item/tool/requestUserInput',params:{threadId:'one',questions:[]}};
  const reqNoTurnHandledEarly={id:'req-3',method:'item/fileChange/requestApproval',params:{threadId:'one'}};

  const ev1=store.observeRequest(req1,'collection-A');
  const ev2=store.observeRequest(req2,'collection-A');
  const ev3=store.observeRequest(reqNoTurnHandledEarly,'collection-A');
  assert.ok(ev1 && ev2 && ev3);
  assert.notEqual(ev1.id,ev2.id);
  assert.equal(ev2.turn,'req:req-2');
  assert.equal(store.resolveRequest(reqNoTurnHandledEarly,'collection-A'),true);
  // Subsequent root turn completion must still emit without colliding with approval pushes.
  const doneEv=store.observe(end(),'collection-A');
  assert.ok(doneEv);

  advance(2100);
  const sent=[];
  const service=new PushService({store,origin:'https://codex.example',send:async(s,p)=>sent.push(p)});
  await service.tick();
  assert.deepEqual(sent.map(p=>({title:p.title,body:p.body})),[
    {title:'My project',body:'等待你审核确认'},
    {title:'My project',body:'等待你审核确认'},
    {title:'My project',body:'本轮已完成'},
  ]);
  assert.equal(store.resolveRequest(reqNoTurnHandledEarly,'collection-A'),false);

  // Remote collection pollRemote handles approval events even when turn is synthetic req:<id>.
  const remote=setup(t);
  remote.store.subscribe(subscription('remote-dev'));
  remote.advance(1000);
  const remoteStream=store.stream(0,0);
  const rawApprovalStreamEvent=remoteStream.events.find(e=>e.turn==='req:req-2');
  assert.ok(rawApprovalStreamEvent);
  const approvalStreamEvent={...rawApprovalStreamEvent,created:remote.store.now()};
  const relayed=[];
  const relayService=new PushService({
    store:remote.store,
    origin:'https://codex.example',
    remote:{requestBackend:async()=>({cursor:remoteStream.cursor,events:[approvalStreamEvent]})},
    send:async(s,p)=>relayed.push(p),
  });
  await relayService.pollRemote();
  remote.advance(2100);
  await relayService.tick();
  assert.equal(relayed.length,1);
  assert.equal(relayed[0].body,'等待你审核确认');
});

test('PushStore snapshots engine per active run so switching engines on the same thread keeps recovery routing intact', t => {
  const { store, dir } = setup(t);
  store.watch('', 'mixed-thread', 'Example report', 'codex');
  store.observe({ method: 'turn/started', params: { threadId: 'mixed-thread', turn: { id: 'codex-turn-1' } } }, '');
  // User switches the same mixed/neutral thread to an external engine before codex-turn-1 finishes
  store.watch('', 'mixed-thread', 'Example report', 'external');
  store.observe({ method: 'turn/started', params: { threadId: 'mixed-thread', turn: { id: 'turn-ext-2' } } }, '');
  const active = store.active();
  assert.equal(active.find(r => r.turn === 'codex-turn-1')?.engine, 'codex');
  assert.equal(active.find(r => r.turn === 'turn-ext-2')?.engine, 'external');
  // Reopening an existing SQLite DB preserves per-run engines
  store.close();
  const reopened = new PushStore(dir);
  t.after(() => reopened.close());
  assert.equal(reopened.active().find(r => r.turn === 'codex-turn-1')?.engine, 'codex');
  assert.equal(reopened.active().find(r => r.turn === 'turn-ext-2')?.engine, 'external');
});

test('one final review check covers all devices and cancels a late close', async t => {
  const {store,advance}=setup(t);
  store.subscribe(subscription('a')); store.subscribe(subscription('b'));
  store.watch('', 'one');
  let checks=0, sent=0;
  const service=new PushService({store,origin:'https://codex.example',send:async()=>{sent++;}});
  service.observeRequest({id:'check',method:'item/tool/requestUserInput',params:{threadId:'one'}},'','',async()=>{
    checks++;
    return false;
  });
  advance(2100);
  await service.tick();
  assert.deepEqual({checks,sent,pending:store.next().length},{checks:1,sent:0,pending:0});
});

test('a review closed during transport backoff is checked again before retry', async t=>{
  const {store,advance}=setup(t);
  store.subscribe(subscription()); store.watch('', 'one');
  let open=true, attempts=0, checks=0;
  const service=new PushService({store,origin:'https://codex.example',send:async()=>{
    attempts++; throw Object.assign(Error('offline'),{statusCode:503});
  }});
  service.observeRequest({id:9,method:'item/tool/requestUserInput',params:{threadId:'one'}},'','',async()=>{
    checks++; return open;
  });
  advance(2100); await service.tick();
  open=false;
  advance(11000); await service.tick();
  assert.deepEqual({attempts,checks,pending:store.next().length},{attempts:1,checks:2,pending:0});
});

test('a resolved approval is cancelled during transport backoff and after an earlier remote poll', async t=>{
  const local=setup(t),remote=setup(t);
  local.store.subscribe(subscription());
  local.store.watch('', 'one');
  const request={id:7,method:'item/tool/requestUserInput',params:{threadId:'one'}};
  let attempts=0;
  const service=new PushService({store:local.store,origin:'https://codex.example',send:async()=>{
    attempts++; throw Object.assign(Error('offline'),{statusCode:503});
  }});
  service.observeRequest(request,'');
  local.advance(2100); await service.tick();
  assert.equal(service.resolveRequest(request,''),true);
  local.advance(11000); await service.tick();
  assert.equal(attempts,1);
  remote.store.watch('team','one');
  remote.store.observeRequest(request,'team');
  service.remote={requestBackend:async path=>{
    const params=new URL(path,'https://example.org').searchParams;
    return remote.store.stream(params.get('after'),params.get('since'));
  }};
  await service.pollRemote();
  assert.equal(local.store.db.prepare("SELECT count(*) AS n FROM deliveries WHERE state='pending'").get().n,1);
  remote.store.resolveRequest(request,'team');
  await service.pollRemote();
  assert.ok(!remote.store.stream(0).events.some(row=>row.status==='approval'));
  local.advance(2100);
  assert.equal(local.store.next().length,0);
});
