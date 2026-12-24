import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { readAccountApps, accountChannel, readToolOverlap, accountAppConfigArgs, accountToolAllowed, accountResourceAllowed } from '../src/collection-apps.mjs';
import { CodexAppServer } from '../src/codex-client.mjs';

test('collection choices close unselected and newly available account apps without enabling account-disabled apps', async () => {
  const client = { async request(method) {
    if (method === 'app/installed') return { apps: [
      { id: 'alpha', runtimeName: 'Alpha', enabled: true, callable: true },
      { id: 'beta', runtimeName: 'Beta', enabled: true, callable: true },
      { id: 'disabled', enabled: false, callable: false },
    ] };
    if (method === 'config/read') return { config: { apps: { beta: { enabled: true }, future: { enabled: true }, disabled: { enabled: false } } } };
    throw new Error('unexpected');
  } };
  const inventory = await readAccountApps(client);
  const args = accountAppConfigArgs(['alpha', 'disabled'], inventory);
  assert.deepEqual(args, ['-c', 'apps._default.enabled=false', '-c', 'apps.alpha.enabled=true', '-c', 'apps.beta.enabled=false', '-c', 'apps.disabled.enabled=false', '-c', 'apps.future.enabled=false']);
  assert.deepEqual(accountAppConfigArgs(undefined, inventory), []);
});

test('app UI resources follow the owning connector permission', () => {
  const apps=[{id:'a',enabled:true,callable:true},{id:'b',enabled:true,callable:true}];
  const server={tools:{a:{_meta:{connector_id:'a',ui:{resourceUri:'ui://a/panel'}}},b:{_meta:{connector_id:'b',ui:{resourceUri:'ui://b/panel'}}}},resources:[]};
  assert.equal(accountResourceAllowed(['a'],apps,server,'ui://a/panel'),true);
  assert.equal(accountResourceAllowed(['a'],apps,server,'ui://b/panel'),false);
  assert.equal(accountResourceAllowed(['a'],apps,server,'ui://unknown'),false);
});

test('malformed official inventory is rejected instead of granting connectors', async () => {
  await assert.rejects(readAccountApps({ request: async method => method === 'app/installed' ? {} : { config: {} } }), /无法读取/);
});

test('an explicit inventory refresh requests the official fresh snapshot and reports refresh failures', async () => {
  const calls=[];
  const client={async request(method,params,timeout){calls.push({method,params,timeout});return method==='app/installed'?{apps:[]}:{config:{}}}};
  await readAccountApps(client,{refresh:true});
  assert.deepEqual(calls.find(call=>call.method==='app/installed'),{method:'app/installed',params:{forceRefresh:true},timeout:65000});
  const failed={async request(method){if(method==='app/installed')throw new Error('offline');return {config:{}}}};
  await assert.rejects(readAccountApps(failed,{refresh:true}),/offline/);
});

test('direct calls require a selected, enabled connector ID in the official tool metadata', () => {
  const installed=[{id:'a',enabled:true,callable:true},{id:'b',enabled:false,callable:true}];
  assert.equal(accountToolAllowed(['a'], installed, {_meta:{connector_id:'a'}}),true);
  assert.equal(accountToolAllowed(['a'], installed, {_meta:{connector_id:'b'}}),false);
  assert.equal(accountToolAllowed(['a','b'], installed, {_meta:{connector_id:'b'}}),false);
  assert.equal(accountToolAllowed(['a'], installed, {}),false);
  assert.equal(accountToolAllowed(null, installed, {}),true);
});

test('installed Codex parses generated app overrides as actual connector IDs', async (t) => {
  if (spawnSync('codex',['--version'],{stdio:'ignore'}).status !== 0) return t.skip('official Codex CLI not installed');
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'cweb-app-config-'));
  const args=accountAppConfigArgs(['app_a'],{apps:[{id:'app_a',enabled:true,callable:true},{id:'app_b',enabled:true,callable:true}],configuredIds:[]});
  const client=new CodexAppServer({cwd:dir,experimental:true,timeoutMs:15000,env:{...process.env,CODEX_HOME:dir},launch:{command:'codex',args:['app-server','--listen','stdio://',...args]}});
  try {
    await client.start();const result=await client.request('config/read',{},15000);
    assert.equal(result.config.apps._default.enabled,false);
    assert.equal(result.config.apps.app_a.enabled,true);
    assert.equal(result.config.apps.app_b.enabled,false);
  } finally {await client.closeAsync();await fs.rm(dir,{recursive:true,force:true,maxRetries:5,retryDelay:100})}
});


test('allocation channels follow provider identifiers and overlap uses paginated runtime tools, independent of labels', async () => {
  assert.equal(accountChannel('connector_team'), 'connector');
  assert.equal(accountChannel('asdk_app_demo'), 'sdk');
  assert.equal(accountChannel('future_app'), 'other');
  const tools = { 'mail.read': { _meta: {connector_id: 'asdk_app_demo', private: 'PRIVATE'} },
    'mail.post': { _meta: {connector_id: 'asdk_app_demo'} }, 'second.read': { _meta: {connector_id:'connector_team'} } };
  const summary = await readToolOverlap({request(method, params) {
    assert.equal(method, 'mcpServerStatus/list');
    return params.cursor ? {data:[{name:'codex_apps', tools}]} :
      {data:[{name:'one',tools:{read:{},post:{}}}, {name:'two',tools:{read:{}}}], nextCursor:'next'};
  }});
  assert.deepEqual(summary, {direct:{one:2,two:1},account:{asdk_app_demo:2,connector_team:1},
    overlaps:[{server:'one',app:'asdk_app_demo',common:2}]});
  await assert.rejects(readToolOverlap({request: () => ({data:[],nextCursor:'loop'})}), /cursor/);
});
