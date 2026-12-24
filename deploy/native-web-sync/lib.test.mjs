import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {atomic,claudeSessionBusy,digest,manifest,mergeCodexConfig,mergeCustomProviders,mergeManaged,parseToml,snapshotDependencyArgs,supportProcess,systemdTimestampNs} from './lib.mjs';

test('Claude idle attestation includes background tools, approvals, queue/terminal ownership and unknown states',()=>{
  const idle={state:'idle',busy:false,backgroundTasks:0,pendingCount:0,turn:null,lockedBy:null,tasks:{}};
  assert.equal(claudeSessionBusy(null),false);
  assert.equal(claudeSessionBusy(idle),false);
  for(const patch of [{state:'running'},{state:'requires_action'},{busy:true},{busy:undefined},{backgroundTasks:1},
    {pendingCount:1},{lockedBy:'terminal'},{turn:{startedAt:1}},{context:{compacting:{startedAt:1}}},
    {tasks:{job:{status:'running'}}},{tasks:{job:{status:'queued'}}},{tasks:true},{backgroundTasks:undefined}]){
    assert.equal(claudeSessionBusy({...idle,...patch}),true,JSON.stringify(patch));
  }
  assert.equal(claudeSessionBusy({...idle,tasks:{job:{status:'completed'}}}),false);
  assert.equal(claudeSessionBusy({...idle,tasks:{watcher:{status:'running',ambient:true}}}),false);
  assert.equal(claudeSessionBusy(undefined),true,'unknown inventory fails closed');
});

test('systemd startup keeps microseconds: a same-second copy before startup never causes a second restart',()=>{
  const copy=BigInt(Date.parse('2026-10-17T19:44:26Z'))*1_000_000n+349_438_700n;
  const started=systemdTimestampNs('Sat 2026-10-17 19:44:26.401052 UTC');
  assert.equal(copy>started,false);
  assert.equal(started,1792266266401052000n);
  assert.equal(started+1n>started,true,'a genuinely later edit is still detected');
  assert.equal(systemdTimestampNs('Sat 2026-10-17 19:44:26 UTC'),1792266266000000000n);
  assert.throws(()=>systemdTimestampNs('n/a'),{code:'UNKNOWN_SERVICE_START_TIME'});
  assert.throws(()=>systemdTimestampNs('Sat 2026-10-17 19:44:26.401052 CST'),{code:'UNKNOWN_SERVICE_START_TIME'});
});

test('managed MCP entries update/remove without touching remote-only entries',()=>{
  assert.deepEqual(mergeManaged({local:{x:1},old:{x:2},shared:{x:3}},{shared:{x:4}},['old','shared']),{local:{x:1},shared:{x:4}});
});
test('Codex sync changes MCP only, preserving models, projects, approvals, comments and host settings',()=>{
  const text='# Host settings\nmodel = "future-model"\n[projects."/srv/development"]\ntrust_level = "trusted"\n[mcp_servers.old]\nurl = "https://old.invalid/mcp"\n[mcp_servers.remote_only]\ncommand = "/bin/true"\n[features]\nunknown_new_feature = true\n';
  const output=mergeCodexConfig(text,{memorybridge:{url:'https://mb.invalid/mcp',http_headers:{Authorization:'Bearer fixture'},enabled:true,startup_timeout_sec:30}},['old']);
  const before=parseToml(text),after=parseToml(output);delete before.mcp_servers;
  assert.deepEqual({...after,mcp_servers:undefined},{...before,mcp_servers:undefined});
  assert.equal(after.mcp_servers.old,undefined);assert.equal(after.mcp_servers.remote_only.command,'/bin/true');assert.equal(after.mcp_servers.memorybridge.http_headers.Authorization,'Bearer fixture');assert.match(output,/# Host settings/);
  assert.equal(mergeCodexConfig(output,{memorybridge:after.mcp_servers.memorybridge},['memorybridge']),output,'idempotent text');
});
test('quoted TOML MCP names and nested tables round trip',()=>{
  const text='model="x"\n["mcp_servers"."a.b"]\ncommand="/bin/true"\n["mcp_servers"."a.b".env]\nX="fixture"\n[other]\nX="preserve"\n';
  const out=mergeCodexConfig(text,{'a.b':{command:'/bin/false',env:{Y:'new'},args:['--hello','a\nb']}},['a.b']);
  assert.deepEqual(parseToml(out).mcp_servers['a.b'],{command:'/bin/false',env:{Y:'new'},args:['--hello','a\nb']});assert.equal(parseToml(out).other.X,'preserve');
});
test('table-looking text inside multiline strings cannot silently corrupt non-MCP settings',()=>{
  const text='instructions="""\n[mcp_servers.fake]\nkeep me\n"""\n[mcp_servers.real]\nurl="https://mb.invalid/mcp"\n';
  assert.throws(()=>mergeCodexConfig(text,{real:{url:'https://new.invalid'}},['real']));
});
test('atomic updates are idempotent, private, backed up, and reject concurrent edits',()=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'native-sync-test-')),file=path.join(dir,'config.json'),backup=path.join(dir,'original');
  assert.equal(atomic(file,'first'),true);assert.equal(atomic(file,'first'),false);assert.equal(fs.statSync(file).mode&0o777,0o600);
  assert.equal(atomic(file,'second',digest('first'),backup),true);assert.equal(fs.readFileSync(backup,'utf8'),'first');
  assert.throws(()=>atomic(file,'overwrite',digest('first')),{code:'CONCURRENT_EDIT'});assert.equal(fs.readFileSync(file,'utf8'),'second');
  fs.symlinkSync(file,path.join(dir,'link'));assert.throws(()=>atomic(path.join(dir,'link'),'no'),{code:'UNSAFE_TARGET'});
});
test('source manifests reject drift, path traversal and links',()=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'native-sync-manifest-'));fs.writeFileSync(path.join(dir,'app.js'),'fixture');
  fs.writeFileSync(path.join(dir,'SOURCE_MANIFEST.sha256'),digest('fixture')+'  app.js\n');assert.equal(manifest(dir).files.length,1);
  fs.writeFileSync(path.join(dir,'app.js'),'changed');assert.throws(()=>manifest(dir),{code:'SOURCE_CHANGED'});
  fs.writeFileSync(path.join(dir,'SOURCE_MANIFEST.sha256'),digest('fixture')+'  ../private\n');assert.throws(()=>manifest(dir),{code:'UNSAFE_MANIFEST_PATH'});
});
test('native support workers do not look like jobs, while background commands defer upgrades',()=>{
  for(const args of [['node','/usr/local/bin/codex','app-server'],['/usr/bin/node','/opt/app/src/collection-sdk-call.mjs'],['codex-code-mode-host']])assert.equal(supportProcess(args),true);
  for(const args of [['/bin/bash','-lc','sleep 300'],['node','/srv/project/server.js'],['python3','worker.py'],['sleep','100']])assert.equal(supportProcess(args),false);
});

test('custom providers sync adds, updates and retires managed providers while preserving remote-only entries',()=>{
  const remoteOnly={id:'local_lab',name:'Local Lab',baseUrl:'http://127.0.0.1:9000/v1',apiKey:'sk-local',models:[{id:'m1'}]};
  const oldManaged={id:'old_api',name:'Old API',baseUrl:'http://127.0.0.1:8100/v1',apiKey:'sk-old',models:[{id:'m0'}]};
  const exampleProvider={id:'example',name:'Example',baseUrl:'http://127.0.0.1:18812/v1',apiKey:'sk-new',models:[{id:'gpt-6.1-sol'}]};
  const initial=JSON.stringify({version:1,providers:[remoteOnly,oldManaged]},null,2)+'\n';
  const mergedText=mergeCustomProviders(initial,[exampleProvider],['old_api']);
  const parsed=JSON.parse(mergedText);
  assert.equal(parsed.version,1);
  assert.deepEqual(parsed.providers.map(p=>p.id),['local_lab','example']);
  assert.equal(mergeCustomProviders(mergedText,[exampleProvider],['example']),mergedText,'idempotent output');
  assert.equal(JSON.parse(mergeCustomProviders('',[exampleProvider],[])).providers[0].baseUrl,'http://127.0.0.1:18812/v1');
  assert.throws(()=>mergeCustomProviders('not-json',[exampleProvider],[]),{code:'CUSTOM_PROVIDERS_INVALID'});
  assert.throws(()=>mergeCustomProviders('',[{id:'../bad'}],[]),{code:'UNSAFE_PROVIDER_ID'});
});

test('isolated Codex validation installs only locked runtime packages without scripts', t=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'native-sync-deps-'));t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  fs.writeFileSync(path.join(root,'package.json'),JSON.stringify({dependencies:{'web-push':'4.0.0'}}));
  assert.throws(()=>snapshotDependencyArgs(root),{code:'RUNTIME_LOCKFILE_REQUIRED'});
  fs.writeFileSync(path.join(root,'package-lock.json'),'{}');
  assert.deepEqual(snapshotDependencyArgs(root),['ci','--omit=dev','--ignore-scripts','--no-audit','--no-fund']);
  fs.writeFileSync(path.join(root,'package.json'),JSON.stringify({devDependencies:{'playwright-core':'1.56.1'}}));
  assert.equal(snapshotDependencyArgs(root),null,'dev-only tooling does not become a production install');
});
