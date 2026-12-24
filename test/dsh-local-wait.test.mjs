import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { ExternalAgentBridge } from '../src/external-agent-bridge.mjs';

for (const stop of [false, true]) test(`local Harness request waiting: ${stop ? 'interruptible' : 'clears on output'}`, async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'cweb-dsh-local-wait-'));
  const script = path.join(dir, 'mock.mjs'), patch = path.join(dir, 'patch.json'), release = path.join(dir, 'release');
  await writeFile(script, `#!/usr/bin/env node
import fs from 'node:fs'; import readline from 'node:readline';
fs.copyFileSync(process.argv[process.argv.indexOf('--patch')+1], ${JSON.stringify(patch)});
const send = m => process.stdout.write(JSON.stringify({jsonrpc:'2.0',...m})+'\\n');
let sid;
const event=(type,data)=>send({method:'session.event',params:{sessionId:sid,event:{type,data}}});
readline.createInterface({input:process.stdin}).on('line',line=>{
 const m=JSON.parse(line), reply=result=>send({id:m.id,result});
 if(m.method==='session/query'){
  sid=m.params.sessionId;
  return reply(m.params.contentBlocks.at(-1).text.startsWith('/')?{kind:'command',execution:{commandId:'setup',result:{kind:'success'}}}:{kind:'turn'});
 }
 if(m.method==='session/wait'){
  event('request/header',{authorization:'private-header',body:'private-prompt'});
  send({method:'session.stream',params:{sessionId:sid,frame:{type:'chunk',chunk:{type:'text-delta',text:''}}}});
  if(!${JSON.stringify(stop)}){
   const timer=setInterval(()=>{
   if(!fs.existsSync(${JSON.stringify(release)}))return;
   clearInterval(timer);
   send({method:'session.stream',params:{sessionId:sid,frame:{type:'chunk',chunk:{type:'text-delta',text:'Answer'}}}});
   event('turn/end',{reason:{kind:'completed'}});
   reply({});
   },10);
  }
  return;
 }
 reply({}); if(m.method==='shutdown')setTimeout(()=>process.exit(0),10);
});
`, { mode: 0o755 });
  const modelId = 'colab-flash';
  const secret = path.join(dir, 'bridge-secret');
  await writeFile(secret, 'fixture-secret', {mode:0o600});
  const notes = [];
  const bridge = new ExternalAgentBridge({ getStateDir: () => dir,
    env: { PATH: process.env.PATH, HOME: dir, CWEB_DSH_HOME: path.join(dir, '.dsh'), CWEB_DSH_BIN: script,
      CWEB_COLAB_INFER_CHANNEL_SECRET_FILE: secret, CWEB_EXTERNAL_STALL_RETRIES: '0' },
    fetchImpl: async () => new Response(JSON.stringify({data:[{id:modelId,context_window:262144}]})), publishNotification: n => notes.push(n),
    createSharedMcp: async () => ({ env: {}, close() {} }),
  });
  t.after(async () => { await bridge.prepareShutdown(); await rm(dir, { recursive: true, force: true }); });
  await bridge.customProviders.provisionColab();
  await bridge.startExternalTurn({ threadId: 'local-wait', params: { model: `custom/colab/${modelId}`, input: [{ type: 'text', text: 'test' }] },
    codex: { request: async () => ({ thread: { id: 'local-wait', cwd: dir, turns: [] } }) }, stateDir: dir });
  const deadline = Date.now() + 8000;
  while (!notes.some(n => n.method === 'turn/progress') && Date.now() < deadline) await new Promise(r => setTimeout(r, 10));
  await new Promise(r => setTimeout(r, 40));
  const progress = notes.filter(n => n.method === 'turn/progress');
  assert.equal(progress.length, 1, 'empty transport chunks must not hide waiting');
  assert.equal(progress[0].params.progress.kind, 'model-wait');
  assert.equal(bridge.activeTurn('local-wait', dir).progress.kind, 'model-wait', 'reconnect snapshot retains waiting');
  const config = JSON.parse(await readFile(patch, 'utf8'));
  const provider = Object.values(config.find(x => x.id === 'llm-pi-ai').config.providers)[0];
  assert.equal(provider.streamIdleTimeoutMs, 540000, 'actual spawned turn receives local budget');
  assert.equal(provider.retryPolicy.maxRetries, 1);
  const turnPlugin = config.flatMap(x => x.insert || []).find(x => x.id === 'cweb-turn-bridge');
  const pluginSource = await readFile(turnPlugin.name, 'utf8');
  assert.match(pluginSource, /installDshHttpTimeout/);
  assert.match(pluginSource, /"timeoutMs":1800000/);
  assert.match(pluginSource, /"baseURL":"http:\/\/127\.0\.0\.1:18771\/v1"/);
  const compaction = config.find(x => x.id === 'compaction-basic').config;
  assert.equal(compaction.auto, true, 'native compaction plugin remains enabled');
  assert.equal(compaction.modelPolicies.find(p => p.model === modelId).thresholdRatio, 0.72);
  if (stop) assert.equal(bridge.interruptTurn('local-wait', null, dir).interrupted, true);
  else await writeFile(release, 'ready');
  while (!notes.some(n => n.method === 'turn/completed') && Date.now() < deadline) await new Promise(r => setTimeout(r, 20));
  const final = notes.find(n => n.method === 'turn/completed')?.params.turn;
  assert.equal(final?.status, stop ? 'interrupted' : 'completed');
  assert.equal(bridge.activeTurn('local-wait', dir), undefined);
  if (!stop) {
    const clear = notes.findIndex(n => n.method === 'turn/progress' && n.params.progress === null);
    const delta = notes.findIndex(n => n.method === 'item/agentMessage/delta');
    assert.ok(clear > 0 && clear < delta, 'real output clears waiting before rendering text');
  }
  assert.ok(!JSON.stringify(notes).includes('private-header'));
  assert.ok(!JSON.stringify(notes).includes('private-prompt'));
});
