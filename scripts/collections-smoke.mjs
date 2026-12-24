// Real native deletion in a disposable home. The synthetic turn points to
// an unreachable loopback provider so this test needs no account or credits.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { setTimeout as pause } from 'node:timers/promises';
import { LocalCollections } from '../src/local-collections.mjs';
import { createUsageCounter, inspectCollectionStorage, verifyNativeRemoval } from '../src/collection-storage.mjs';
import { ExternalAgentBridge } from '../src/external-agent-bridge.mjs';
import { SubmittedInputs } from '../src/submitted-inputs.mjs';
import { HistoryAssets } from '../src/history-assets.mjs';

const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'oweb-native-collection-'));
const stateDir = path.join(tmp, 'state'), codexHome = path.join(tmp, '.codex');
const bridge = new ExternalAgentBridge({getStateDir: () => stateDir, env: {HOME:tmp}});
const deps = { stateDir, codexHome, bridge, cold:bridge.getColdArchive(stateDir),
  inputs:new SubmittedInputs(path.join(stateDir,'inputs')), assets:new HistoryAssets(path.join(stateDir,'assets')),
  registeredWorkspaces:new Set(), neutral:{get:()=>null}, modelSettings:{get:()=>({})}, rolloverLinks:{get:()=>null} };
let child, holder;
async function stop(proc) {
  if (!proc?.pid || proc.exitCode != null || proc.signalCode) return;
  const done = once(proc, 'exit');
  proc.kill('SIGTERM');
  const force = setTimeout(() => proc.kill('SIGKILL'), 2500);
  try { await done; } finally { clearTimeout(force); }
}
try {
  assert.ok(createUsageCounter().safe(tmp));
  await fs.mkdir(codexHome);
  await fs.writeFile(path.join(codexHome,'config.toml'), [
    'model_provider="localtest"', 'model="test-local"', '[model_providers.localtest]',
    'name="localtest"', 'base_url="http://127.0.0.1:1/v1"', 'wire_api="responses"',
    'request_max_retries=0', 'stream_max_retries=0',
  ].join('\n'));
  const store = new LocalCollections({stateDir, defaultRoot:path.join(tmp, 'projects'),codexHome});
  await store.init();
  const col = await store.create({name:'Native cleanup'});
  const external = path.join(tmp,'deployed');
  await fs.writeFile(external, 'preserve');
  await fs.symlink(external, path.join(col.path,'release'));
  await fs.writeFile(path.join(col.path,'owned.txt'), 'owned');
  const endpoint = 'http://127.0.0.1:1';
  child = spawn(process.env.CODEX_BIN || 'codex',['app-server','--listen','stdio://'],{
    stdio:['pipe','pipe','ignore'],cwd:tmp,
    env:{HOME:tmp, CODEX_HOME:codexHome, PATH:process.env.PATH, CODEX_DISABLE_TELEMETRY:'1',
      HTTPS_PROXY:endpoint, HTTP_PROXY:endpoint, OPENAI_BASE_URL:endpoint+'/v1'},
  });
  await once(child, 'spawn');
  const lines = createInterface({input:child.stdout});
  const stream = lines[Symbol.asyncIterator]();
  let seq = 0;
  async function call(method,params) {
    const id = ++seq;
    child.stdin.write(JSON.stringify({id,method,params})+'\n');
    const expired = setTimeout(() => child.kill('SIGTERM'), 12_000);
    try {
      for (;;) {
        const line = await stream.next();
        assert.ok(!line.done,'App Server exited during ' + method);
        const message = JSON.parse(line.value);
        if (message.id !== id) continue;
        assert.ok(!message.error, method + ' failed: ' + message.error?.message);
        return message.result;
      }
    } finally { clearTimeout(expired); }
  }
  await call('initialize',{clientInfo:{name:'owebcheck',title:'OWeb',version:'1.0.0'},capabilities:{experimentalApi:true}});
  child.stdin.write('{"method":"initialized","params":{}}\n');
  const {thread} = await call('thread/start',{cwd:col.path,ephemeral:false});
  await store.attachThread(col.id, thread.id);
  await call('thread/name/set',{threadId:thread.id,name:'Deletion fixture'});
  await call('turn/start',{threadId:thread.id,input:[{type:'text',text:'offline fixture'}]});
  let stopped = false;
  for (let n=0;n<30;n++) {
    await pause(250);
    const {data} = await call('thread/turns/list',{threadId:thread.id,limit:2});
    if (n===2 && data?.[0]?.status==='inProgress') await call('turn/interrupt',{threadId:thread.id,turnId:data[0].id});
    if (data?.length && ['failed','completed','interrupted'].includes(data[0].status)) { stopped = true; break; }
  }
  assert.ok(stopped, 'Synthetic turn did not reach a terminal state');
  await pause(500);
  const options = {
    inspectStorage:(item,ids)=>inspectCollectionStorage(item,ids,deps),
    deleteThread:threadId=>call('thread/delete',{threadId}),
    verifyThreads:(_,plan)=>verifyNativeRemoval(plan,codexHome),
  };
  const usage = await store.usage(col.id,options);
  assert.ok(usage.nativeBytes>0 && usage.indexRows>0 && usage.workspaceBytes===5);
  options.revision = usage.revision;
  holder = spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{cwd:col.path,stdio:'ignore'});
  await once(holder,'spawn');
  await assert.rejects(store.delete(col.id,col.name,options),{code:'COLLECTION_DEPLOYMENT_REFERENCE'});
  await stop(holder);
  const result = await store.delete(col.id,col.name,options);
  assert.ok(result.deleted && !store.getSync(col.id));
  await assert.rejects(fs.stat(col.path),{code:'ENOENT'});
  assert.equal(await fs.readFile(external,'utf8'),'preserve');
  const remaining = (await inspectCollectionStorage(col,[thread.id],deps)).totals;
  for (const key of ['workspaceBytes','nativeBytes','indexRows','logBytes']) assert.equal(remaining[key],0,key);
  console.log('COLLECTION_NATIVE_DELETE_OK',JSON.stringify({nativeBytes:usage.nativeBytes,indexRows:usage.indexRows,
    logBytes:usage.logBytes, remainingIndexRows:remaining.indexRows, remainingNativeBytes:remaining.nativeBytes, externalPreserved:true}));
} finally {
  await stop(holder);
  await stop(child);
  bridge.closeColdArchives();
  await fs.rm(tmp,{recursive:true,force:true});
}
