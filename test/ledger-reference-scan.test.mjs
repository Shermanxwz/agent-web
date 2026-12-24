import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {LedgerReferenceParser,scanLedgerReferences,pruneReferenceReceipts} from '../src/ledger-reference-scan.mjs';
import {runCodexWebLifecycleMaintenance} from '../src/lifecycle-maintenance.mjs';
async function fixture(t){const d=await fs.mkdtemp(path.join(os.tmpdir(),'cweb-refscan-'));t.after(()=>fs.rm(d,{recursive:true,force:true}));return d;}
const doc={agySessionId:'root-😀',externalTurns:[{sessionId:'a',engine:'agy',items:[{output:'fake "sessionId":"bad" \\ 😀'}]},{engine:'agy',nativeSessionId:'m',engineSessionId:'mm'},{engine:'dsh',sessionId:'d',status:'inProgress'}]};
test('one-byte chunks and serialized restarts preserve UTF-8, escapes and reordered metadata',()=>{
 let parser=new LedgerReferenceParser();
 for(const byte of Buffer.from(JSON.stringify(doc))){parser.push(Buffer.from([byte]));parser=new LedgerReferenceParser(JSON.parse(JSON.stringify(parser.state)));}
 assert.deepEqual(parser.finish(),{refs:{agy:['root-😀','a','mm','m'],dsh:['d']},turnCount:3,inProgress:true});
});
test('invalid and truncated JSON never produces a complete reference graph',()=>{
 for(const text of ['{}','[]','{"externalTurns":null}','{"externalTurns":[null]}','{"externalTurns":[],}','{"externalTurns":[],"externalTurns":[]}','{"externalTurns":[],"x":"\\q"}','{"externalTurns":[],"x":01}','{"externalTurns":[]}true','{"externalTurns":[{"engine":"agy","engine":"dsh"}]}','{"externalTurns":[]']){
  assert.throws(()=>{const p=new LedgerReferenceParser();p.push(Buffer.from(text));p.finish();},undefined,text);
 }
 const p=new LedgerReferenceParser();assert.throws(()=>p.push(Buffer.concat([Buffer.from('{"externalTurns":[],"x":"'),Buffer.from([0xc0,0xaf]),Buffer.from('"}')])),/UTF-8/);
});
test('valid non-reference structures cannot inject IDs and agree across chunk sizes',()=>{
 for(let n=0;n<80;n++){
  const value={...doc,tool:{sessionId:'evil',deep:[true,false,null,-1.2e3,[],{},'"\\\n😀'.repeat(n)],['long'.repeat(n)]:0}};
  const bytes=Buffer.from(JSON.stringify(value)),p=new LedgerReferenceParser();
  for(let i=0;i<bytes.length;i+=n+1)p.push(bytes.subarray(i,i+n+1));
  assert.deepEqual(p.finish().refs,{agy:['root-😀','a','mm','m'],dsh:['d']});
 }
});
test('checkpoint resumes across fresh instances and version changes/corruption invalidate it',async t=>{
 const d=await fixture(t),file=path.join(d,'ledger.json'),cacheDir=path.join(d,'cache');await fs.writeFile(file,JSON.stringify(doc));
 let result=await scanLedgerReferences(file,{cacheDir,maxBytes:7});assert.equal(result.complete,false);assert.equal(result.offset,7);
 do{result=await scanLedgerReferences(file,{cacheDir,maxBytes:17,maxMs:1000});}while(!result.complete);
 assert.equal(result.resumed,true);assert.equal((await scanLedgerReferences(file,{cacheDir})).bytesRead,0);
 const replacement=path.join(d,'new');await fs.writeFile(replacement,JSON.stringify({externalTurns:[{engine:'agy',sessionId:'new'}]}));await fs.rename(replacement,file);
 result=await scanLedgerReferences(file,{cacheDir});assert.deepEqual(result.refs.agy,['new']);assert.ok(result.bytesRead>0);
 const receipt=path.join(cacheDir,(await fs.readdir(cacheDir))[0]);await fs.writeFile(receipt,'broken');
 assert.ok((await scanLedgerReferences(file,{cacheDir})).bytesRead>0);
});
test('replacement and same-inode mutation during scanning fail closed',async t=>{
 const d=await fixture(t),file=path.join(d,'ledger.json'),cacheDir=path.join(d,'cache');
 for(const replace of [true,false]){
  await fs.writeFile(file,JSON.stringify(doc));let changed=false;
  const result=await scanLedgerReferences(file,{cacheDir,chunkBytes:8,afterChunk:async()=>{if(changed)return;changed=true;if(replace){await fs.writeFile(file+'.next',JSON.stringify(doc));await fs.rename(file+'.next',file);}else{await fs.appendFile(file,' ');}}});
  assert.equal(result.complete,false);assert.equal(result.reason,'source_changed');
 }
});
test('large tool output is scanned under a 48 MiB JS heap and reused without rereading',async t=>{
 const d=await fixture(t),file=path.join(d,'large.json'),h=await fs.open(file,'w');
 await h.write('{"externalTurns":[{"engine":"agy","items":[{"output":"');const block=Buffer.alloc(1024*1024,97);
 for(let i=0;i<70;i++)await h.write(block);
 await h.write('"}],"sessionId":"tail-id"}]}');await h.close();
 const moduleUrl=new URL('../src/ledger-reference-scan.mjs',import.meta.url).href;
 const script=`import {scanLedgerReferences} from ${JSON.stringify(moduleUrl)};let r,passes=0;do{r=await scanLedgerReferences(${JSON.stringify(file)},{cacheDir:${JSON.stringify(path.join(d,'cache'))},maxBytes:4*1024*1024,maxMs:1000});passes++;}while(!r.complete);if(r.refs.agy[0]!=='tail-id')throw Error('missing tail');console.log(JSON.stringify({passes,cached:(await scanLedgerReferences(${JSON.stringify(file)},{cacheDir:${JSON.stringify(path.join(d,'cache'))}})).cached}));`;
 const run=spawnSync(process.execPath,['--max-old-space-size=48','--input-type=module','-e',script],{encoding:'utf8',timeout:60000});
 assert.equal(run.status,0,run.stderr);const stats=JSON.parse(run.stdout);assert.ok(stats.passes>1);assert.equal(stats.cached,true);
});
test('incomplete shared graph protects host engines while independent collection cleanup proceeds',async t=>{
 const d=await fixture(t),host=path.join(d,'host'),col=path.join(d,'col'),gh=path.join(d,'gemini'),cg=path.join(d,'col-gemini');
 await fs.mkdir(path.join(host,'external-turns'),{recursive:true});await fs.mkdir(path.join(col,'external-turns'),{recursive:true});
 await fs.writeFile(path.join(host,'external-turns','bad.json'),'broken');await fs.writeFile(path.join(col,'external-turns','ok.json'),JSON.stringify({externalTurns:[{engine:'agy',sessionId:'kept'}]}));
 async function brain(home,id){const dir=path.join(home,'antigravity-cli','brain',id);await fs.mkdir(dir,{recursive:true});await fs.writeFile(path.join(dir,'log'),'old');await fs.utimes(path.join(dir,'log'),1,1);await fs.utimes(dir,1,1);return dir;}
 const hostOrphan=await brain(gh,'host-orphan'),colOrphan=await brain(cg,'col-orphan'),kept=await brain(cg,'kept');
 const r=await runCodexWebLifecycleMaintenance({stateDir:host,additionalStateDirs:[col],geminiHomes:[gh,cg],homeReferenceScopes:{[cg]:[col]},summaryStatePath:null,referencesOnly:true});
 assert.equal(r.referenceGraphComplete,false);assert.ok(await fs.stat(hostOrphan));assert.ok(await fs.stat(kept));await assert.rejects(fs.stat(colOrphan),{code:'ENOENT'});
});
test('pending large scans protect references and continuation eventually collects only true orphans',async t=>{
 const d=await fixture(t),state=path.join(d,'state'),gh=path.join(d,'gemini'),file=path.join(state,'external-turns','t.json');await fs.mkdir(path.dirname(file),{recursive:true});
 await fs.writeFile(file,JSON.stringify({externalTurns:[{engine:'agy',sessionId:'kept',items:[{text:'x'.repeat(6000)}]}]}));
 const dirs=[];for(const id of ['kept','orphan']){const dir=path.join(gh,'antigravity-cli','brain',id);await fs.mkdir(dir,{recursive:true});await fs.writeFile(path.join(dir,'log'),'old');await fs.utimes(path.join(dir,'log'),1,1);await fs.utimes(dir,1,1);dirs.push(dir);}
 const args={stateDir:state,geminiHomes:[gh],summaryStatePath:null,referencesOnly:true,referenceScanOptions:{maxBytes:1000,maxMs:1000}};
 let r=await runCodexWebLifecycleMaintenance(args);assert.equal(r.referenceScanPending,true);assert.ok(await fs.stat(dirs[1]));
 for(let i=0;i<10&&r.referenceScanPending;i++)r=await runCodexWebLifecycleMaintenance(args);
 assert.equal(r.referenceGraphComplete,true);assert.ok(await fs.stat(dirs[0]));await assert.rejects(fs.stat(dirs[1]),{code:'ENOENT'});
 await fs.unlink(file);await pruneReferenceReceipts(path.join(state,'lifecycle-references'),[]);assert.deepEqual(await fs.readdir(path.join(state,'lifecycle-references')),[]);
});

test('a previously completed scope changed by a later scan cannot authorize deletion',async t=>{
 const d=await fixture(t),a=path.join(d,'a'),b=path.join(d,'b'),gh=path.join(d,'gh');
 for(const root of [a,b])await fs.mkdir(path.join(root,'external-turns'),{recursive:true});
 const first=path.join(a,'external-turns','a.json');await fs.writeFile(first,JSON.stringify({externalTurns:[]}));await fs.writeFile(path.join(b,'external-turns','b.json'),JSON.stringify({externalTurns:[],padding:'x'.repeat(1000)}));
 const orphan=path.join(gh,'antigravity-cli','brain','now-referenced');await fs.mkdir(orphan,{recursive:true});await fs.writeFile(path.join(orphan,'log'),'old');await fs.utimes(path.join(orphan,'log'),1,1);await fs.utimes(orphan,1,1);
 let calls=0;
 const r=await runCodexWebLifecycleMaintenance({stateDir:a,additionalStateDirs:[b],geminiHomes:[gh],summaryStatePath:null,referencesOnly:true,referenceScanOptions:{afterChunk:async()=>{if(++calls===2)await fs.writeFile(first,JSON.stringify({externalTurns:[{engine:'agy',sessionId:'now-referenced'}]}));}}});
 assert.equal(r.referenceGraphComplete,false);assert.ok(await fs.stat(orphan));
});
test('partial scans are scheduled again without a six-hour wait, including shutdown guard',async()=>{
 const vm=await import('node:vm');const source=await fs.readFile(new URL('../src/server.mjs',import.meta.url),'utf8');
 const start=source.indexOf('let hostLifecycleInFlight = null;'),end=source.indexOf('\nasync function sandboxSessionsApi',start);
 const calls=[],timers=[];const ctx=vm.createContext({path,shuttingDown:false,hostConfig:{stateDir:'/state'},hostCodexHome:()=>'/codex',externalBridge:{getGeminiHome:()=>'/gemini',getDshHome:()=>'/dsh'},listLocalCollectionScopes:async()=>({collections:[],complete:true}),runCodexWebLifecycleMaintenance:async args=>{calls.push(args);return{referenceScanPending:calls.length===1};},setTimeout:(fn,ms)=>{timers.push({fn,ms});return{unref(){}};},console:{error(){}}});
 vm.runInContext(source.slice(start,end),ctx);await ctx.runHostLifecycleMaintenanceOnce();assert.equal(timers.length,1);assert.equal(timers[0].ms,10000);
 timers[0].fn();await new Promise(resolve=>setImmediate(resolve));assert.equal(calls.length,2);assert.equal(calls[1].referencesOnly,true);assert.equal(timers.length,1);
 ctx.shuttingDown=true;await ctx.runHostLifecycleMaintenanceOnce();assert.equal(calls.length,2);
});

test('disappearance during a scan requests a fresh inventory instead of completing stale data',async t=>{
 const d=await fixture(t),file=path.join(d,'ledger.json');await fs.writeFile(file,JSON.stringify(doc));let once=false;
 const result=await scanLedgerReferences(file,{cacheDir:path.join(d,'cache'),afterChunk:async()=>{if(!once){once=true;await fs.unlink(file);}}});
 assert.equal(result.complete,false);assert.equal(result.reason,'source_changed');
});
