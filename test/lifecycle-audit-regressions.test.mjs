import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { SharedJsonReader } from '../src/shared-json-reader.mjs';
import { readTranscriptDelta } from '../src/transcript-delta.mjs';

import { removeOwnedLocalTree } from '../src/local-tree-removal.mjs';
import { SandboxSessionStore, distillSandboxConversation, readSandboxNativeContext } from '../src/sandbox-sessions.mjs';
import { SummaryGate } from '../src/lifecycle-maintenance.mjs';
import { terminalTurnEvent } from '../src/terminal-turn-event.mjs';
import { SandboxHistory } from '../src/sandbox-history.mjs';
import { mergeTurnPage } from '../src/external-history.mjs';

test('transcript rotation at the same path does not skip replacement content', async t => {
  const dir = await fixture(t), file = path.join(dir, 'transcript.jsonl'), state = {};
  await fs.writeFile(file, JSON.stringify({type:'USER_INPUT',content:'old'}) + '\n');
  await readTranscriptDelta(state, file);
  const next = path.join(dir, 'replacement.jsonl');
  await fs.writeFile(next, JSON.stringify({type:'USER_INPUT',content:'new and longer'}) + '\n');
  await fs.rename(next, file);
  assert.equal((await readTranscriptDelta(state, file))[0]?.content, 'new and longer');
  assert.deepEqual(await readTranscriptDelta(state, file), []);
});
test('failed cleanup intent cannot allocate scratch, and uncertain submission never replays', async () => {
  const source = await fs.readFile(new URL('../src/server.mjs', import.meta.url), 'utf8');
  const start = source.indexOf('let sandboxSweepInFlight = null;');
  const end = source.indexOf('\n}', start) + 2;
  const entry = { threadId: 'old', cwd: '/owned/.sandbox/sandbox-old', sandboxDir: '/owned/.sandbox/sandbox-old', attachmentPaths: [], lastActiveAt: 0 };
  let failIntent = true, allocated = 0, started = 0;
  const context = vm.createContext({ path, Date, randomUUID: () => 'next', shuttingDown: false,
    externalBridge: { readLedger: async () => ({ externalTurns: [] }) },
    codex: { isReady: () => true }, config: { stateDir: '/state' }, controlState: { webWriteEnabled: true },
    sandboxSessions: { idleMs: 1, list: () => [entry], has: () => true,
      patch: (_id, value) => { if (value.cleanup && failIntent) throw Error('disk full'); Object.assign(entry, structuredClone(value)); } },
    sandboxStillIdle: async () => true, readSandboxNativeContext: async () => ({ turns: [{id:'turn'}], cwd: entry.cwd }),
    modelSettings: { get: () => ({}) }, sandboxFinalizing: new Set(),
    sandboxHistory: { save: () => ({ groupId: 'history' }) },
    conversations: { sandboxRootPath: () => '/owned/.sandbox', createSandboxDirectory: async () => { allocated++; return { path: '/owned/.sandbox/sandbox-next' }; } },
    managedParams: (_method, params) => params,
    sendOfficialWithContextPolicy: async () => { started++; throw Error('connection lost after submission'); },
    console: { error() {} },
  });
  vm.runInContext(source.slice(start, end), context);
  assert.equal((await context.sweepSandboxSessions())[0].action, 'deferred');
  assert.equal(allocated, 0);
  failIntent = false;
  await context.sweepSandboxSessions();
  assert.equal(entry.cleanup.replacementPending, true);
  assert.equal(allocated, 1);
  await context.sweepSandboxSessions();
  assert.equal(started, 1);
  assert.equal(allocated, 1);
});

test('retained text archive survives reopening, pages across cycles, omits tools/images and isolates deletion',async t=>{
  const dir=await fixture(t),file=path.join(dir,'archive.sqlite');let archive=new SandboxHistory(file);
  const turns=[{id:'old',startedAt:100,status:'completed',items:[{type:'userMessage',content:[{type:'text',text:'完整文字😀'},{type:'localImage',path:'/private/image'}]},{type:'agentMessage',text:'答案保留'},{type:'commandExecution',aggregatedOutput:'SECRET_TOOL_OUTPUT'}]}];
  archive.save('one','cycle1',turns);archive.save('one','cycle1',turns);
  archive.save('one','cycle2',[{...turns[0],startedAt:200}]);archive.save('other','cycle3',turns);
  assert.throws(()=>archive.save('one','cycle1',[{...turns[0],items:[]}]),/conflicts/);
  archive.close();archive=new SandboxHistory(file);t.after(()=>archive.close());
  const metadata=archive.metadata('one');assert.equal(metadata.length,2);
  const page=await mergeTurnPage({threadId:'new',params:{limit:1,sortDirection:'desc'},external:metadata,readPage:async()=>({data:[],nextCursor:null}),mapExternal:t=>t.source});
  assert.equal(page.data[0].startedAt,200);assert.ok(page.nextCursor);
  const next=await mergeTurnPage({threadId:'new',params:{limit:1,sortDirection:'desc',cursor:page.nextCursor},external:metadata,readPage:async()=>({data:[],nextCursor:null}),mapExternal:t=>t.source});
  assert.equal(next.data[0].startedAt,100);assert.equal(next.nextCursor,null);
  assert.match(JSON.stringify(next.data),/完整文字😀/);assert.doesNotMatch(JSON.stringify(next.data),/SECRET_TOOL_OUTPUT|private\/image/);
  assert.equal(archive.search('one','答案保留').length,2);
  archive.remove('one');assert.equal(archive.metadata('one').length,0);assert.equal(archive.metadata('other').length,1);
});

test('terminal events retain small results and bound large tool payloads without mutating history', () => {
  const small = {id:'small',status:'completed',items:[{type:'agentMessage',text:'Done'}]};
  assert.equal(terminalTurnEvent(small), small);
  const large = {id:'large',status:'completed',completedAt:123,items:[{type:'commandExecution',aggregatedOutput:'x'.repeat(1_000_000)}]};
  const event = terminalTurnEvent(large);
  assert.equal(event.id, 'large'); assert.equal(event.status, 'completed');
  assert.equal(event.itemsView, 'notLoaded'); assert.ok(JSON.stringify(event).length < 1024);
  assert.equal(large.items[0].aggregatedOutput.length, 1_000_000);
});

async function fixture(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'cweb-audit-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true })); return dir;
}
test('concurrent ledger readers share one parsed version and invalidate after replacement', async () => {
  let count = 0, release;
  const gate = new Promise(resolve => { release = resolve; });
  const reader = new SharedJsonReader({ read: async () => { count++; await gate; return '{"externalTurns":[{"id":"t"}]}'; } });
  const stat = { ino: 1, size: 100, mtimeMs: 10, ctimeMs: 10 };
  const requests = Array.from({length:20}, () => reader.load('ledger', stat));
  release(); const rows = await Promise.all(requests);
  assert.equal(count, 1); assert.ok(rows.every(row => row === rows[0]));
  assert.equal(await reader.load('ledger', stat), rows[0]);
  assert.notEqual(await reader.load('ledger', {...stat, ino:2}), rows[0]);
  assert.equal(count, 2);
});
test('large transcript baseline keeps latest user turn and preserves split UTF-8 append', async t => {
  const dir=await fixture(t), file=path.join(dir,'transcript.jsonl'), state={};
  await fs.writeFile(file, JSON.stringify({type:'USER_INPUT',content:'old'})+'\n'+Array.from({length:300},()=>JSON.stringify({type:'GENERIC',content:'x'.repeat(8192)})).join('\n')+'\n'+JSON.stringify({type:'USER_INPUT',content:'latest'})+'\n');
  const rows=await readTranscriptDelta(state,file,{latestTurnOnly:true});
  assert.equal(rows.length,1); assert.equal(rows[0].content,'latest');
  const next=Buffer.from(JSON.stringify({type:'PLANNER_RESPONSE',content:'完成'})+'\n');
  const cut=next.indexOf(Buffer.from('完成'))+1;
  await fs.appendFile(file,next.subarray(0,cut)); assert.deepEqual(await readTranscriptDelta(state,file),[]);
  await fs.appendFile(file,next.subarray(cut)); assert.equal((await readTranscriptDelta(state,file))[0].content,'完成');
  assert.deepEqual(await readTranscriptDelta(state,file),[]);
});
test('sandbox distillation distinguishes failed writes, malformed model output and durable duplicates', async t => {
  const dir=await fixture(t), spool=path.join(dir,'spool');
  const args={threadId:'tid',spoolDir:spool,endpoints:['http://127.0.0.1/test'],codexTurns:[{id:'t',items:[{type:'userMessage',text:'Keep my preference for dark UI.'}]}]};
  const fetchImpl=async()=>({ok:true,json:async()=>({choices:[{message:{content:JSON.stringify({worth_saving:true,memories:['User prefers dark UI.']})}}]})});
  await fs.mkdir(spool); await fs.writeFile(path.join(spool,'pending'),'blocked');
  assert.equal((await distillSandboxConversation({...args,fetchImpl})).status,'deferred_spool_write_failed');
  await fs.unlink(path.join(spool,'pending'));
  assert.equal((await distillSandboxConversation({...args,fetchImpl})).status,'distilled');
  assert.equal((await distillSandboxConversation({...args,fetchImpl})).status,'already_distilled');
  const bad=async()=>({ok:true,json:async()=>({choices:[{message:{content:'{}'}}]})});
  assert.equal((await distillSandboxConversation({...args,fetchImpl:bad})).status,'deferred_llm_unavailable');
  assert.equal((await distillSandboxConversation({...args,spoolDir:'',env:{HOME:dir},fetchImpl})).status,'deferred_no_spool');
});
test('long dialogue includes middle chunks before reporting a successful summary', async t => {
  const dir=await fixture(t), prompts=[];
  const result=await distillSandboxConversation({threadId:'long',spoolDir:dir,endpoints:['http://127.0.0.1/test'],codexTurns:[{id:'t',items:[{type:'userMessage',text:'a'.repeat(13000)+'MIDDLE_MUST_BE_READ'+'z'.repeat(14000)}]}],fetchImpl:async(url,options)=>{prompts.push(JSON.parse(options.body).messages[1].content);return{ok:true,json:async()=>({choices:[{message:{content:'{"worth_saving":false,"memories":[]}'}}]})};}});
  assert.equal(prompts.length,3);assert.match(prompts.join(''),/MIDDLE_MUST_BE_READ/);assert.equal(result.status,'distilled');
});
test('sandbox history uses official summary pages, fails on a repeated cursor and never requests full rollout', async () => {
  const calls=[]; let pages=0;
  const client={request:async(method,params)=>{calls.push({method,params});if(method==='thread/read')return{thread:{id:'t',status:'idle'}};return{data:[{id:String(++pages),items:[{type:'agentMessage',text:'page '+pages},{type:'commandExecution',aggregatedOutput:'large tool'}]}],nextCursor:pages===1?'next':null};}};
  const result=await readSandboxNativeContext(client,'t');assert.equal(result.turns.length,2);assert.equal(result.turns[1].items[0].text,'page 2');
  assert.ok(calls.every(c=>c.params.includeTurns!==true)); assert.equal(result.turns[0].items.length,1);
  await assert.rejects(()=>readSandboxNativeContext({request:async method=>method==='thread/read'?{thread:{id:'t'}}:{data:[],nextCursor:'same'}},'t'),/did not advance/);
});
test('cleanup rejects nested mounts and symlink ancestors; unknown summary coverage preserves originals',async t=>{
  const dir=await fixture(t), root=path.join(dir,'owned'), child=path.join(root,'cloud');await fs.mkdir(child,{recursive:true});
  const mountinfo=path.join(dir,'mountinfo');await fs.writeFile(mountinfo,`1 0 0:1 / / rw - ext4 root rw\n2 1 0:2 / ${child} rw - fuse.sshfs remote rw\n`);
  await assert.rejects(()=>removeOwnedLocalTree(root,{mountinfo}),/mount/);assert.ok(await fs.stat(child));
  const alias=path.join(dir,'alias');await fs.symlink(root,alias);
  await assert.rejects(()=>removeOwnedLocalTree(path.join(alias,'cloud'),{mountinfo}),/symlink/);
  const gate=new SummaryGate({enabled:true,maxCompletedDay:'2099-01-01',completedKeys:new Set(['2026-11-15:antigravity:another'])});
  assert.equal(gate.allowsTs(1794740000,1794830000,{agent:'antigravity',sessionId:'unsaved'}),false);
});
test('sandbox cleanup intent survives reload and a corrupt registry is never silently reset',async t=>{
  const dir=await fixture(t), file=path.join(dir,'sessions.json'), store=new SandboxSessionStore(file);
  store.register('old',{mode:'cycle',cwd:dir});store.patch('old',{cleanup:{newThreadId:'replacement',distillStatus:'distilled'}});
  assert.equal(new SandboxSessionStore(file).get('old').cleanup.newThreadId,'replacement');
  await fs.writeFile(file,'broken');assert.throws(()=>new SandboxSessionStore(file),/unreadable/);assert.equal(await fs.readFile(file,'utf8'),'broken');
});

async function hostLifecycleFixture(overrides) {
  const source = await fs.readFile(new URL('../src/server.mjs', import.meta.url), 'utf8');
  const start = source.indexOf('let hostLifecycleInFlight = null;');
  const end = source.indexOf('\nasync function sandboxSessionsApi', start);
  const ctx = vm.createContext({
    path, shuttingDown: false, hostConfig: { stateDir: '/state' }, hostCodexHome: () => '/codex',
    externalBridge: { getGeminiHome: () => '/agy', getDshHome: () => '/dsh' },
    collections: { listSync: () => [], threadIndex: new Map() },
    runCodexWebLifecycleMaintenance: async () => ({ warnings: [], finishedAt: 120 }),
    console: { error() {} }, ...overrides,
  });
  vm.runInContext(source.slice(start, end), ctx);
  return ctx.runHostLifecycleMaintenanceOnce;
}

test('host reports unavailable integrations separately from disabled and deferred maintenance', async () => {
  let calls = 0;
  const api = (enabled, runMaintenance) => Object.assign(() => {}, { enabled, runMaintenance });
  const run = await hostLifecycleFixture({
    cloudBrowserApi: api(true, async () => ({ ok: true, cache_deferred: true, downloads_removed: 2 })),
    museJarvisApi: api(false, () => { calls++; }),
    dotsBridgeApi: api(true, async () => null),
    geminiBridgeApi: api(true, () => { throw new Error('private host details'); }),
  });
  const report = await run();
  assert.equal(calls, 0);
  assert.deepEqual({ ...report.maintenanceStatus }, {
    cloud_browser: 'cache_deferred', muse: 'disabled', dots: 'unavailable', gemini: 'error',
  });
  assert.deepEqual([...report.warnings], ['maintenance_dots_unavailable', 'maintenance_gemini_error']);
  assert.equal(report.ephemeralRemoved, 2);
  assert.doesNotMatch(JSON.stringify(report), /private host details/);
  const follow = await run({ referencesOnly: true });
  assert.deepEqual(follow.maintenanceStatus, report.maintenanceStatus);
  assert.equal(follow.lastFullFinishedAt, 120);
});

test('partial companion cleanup keeps real counts, including stale state files, and warns once', async () => {
  const api = data => Object.assign(() => {}, { enabled: true, runMaintenance: async () => data });
  const run = await hostLifecycleFixture({
    museJarvisApi: api({ ok: false, file_errors: 2, stale_tmp_removed: 1, bytes_saved: 4 }),
    dotsBridgeApi: api({ ok: true, stale_tmp_removed: 2, pruned_media: 1, bytes_saved: 12 }),
    geminiBridgeApi: api({ ok: true, stale_tmp_removed: 1, pruned_media: 1, bytes_saved: 8 }),
  });
  const report = await run();
  assert.equal(report.maintenanceStatus.muse, 'partial');
  assert.deepEqual([...report.warnings], ['maintenance_muse_partial']);
  assert.equal(report.ephemeralRemoved, 6);
  assert.equal(report.ephemeralBytesSaved, 24);
});

test('state cleanup surfaces partial runs and never prunes preferences on missing identity evidence', async () => {
  let received;
  const run = await hostLifecycleFixture({
    pruneStateArtifacts: () => ({ removed: ['temporary'], fileErrors: 1 }),
    collections: { listSync: () => [{ id: 'local' }], threadIndex: new Map([['kept-chat', 'local']]) },
    modelScopeKey: (id) => 'collection:' + id,
    collectKnownThreadIds: ({ extraThreadIds }) => {
      assert.ok(extraThreadIds.includes('kept-chat'));
      return { ids: new Set(), complete: false };
    },
    modelSettings: { prune(input) { received = input; return {}; } },
  });
  const report = await run();
  assert.ok(received.liveScopeKeys.has('collection:local'));
  assert.equal(received.liveThreadIds, null);
  assert.equal(report.stateArtifactsRemoved, 1);
  for (const key of ['state_artifacts', 'model_settings']) {
    assert.equal(report.maintenanceStatus[key], 'partial');
  }
});
