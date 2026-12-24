import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { ExternalAgentBridge } from '../src/external-agent-bridge.mjs';

const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
for (const resume of [false, true]) test(`Harness child notifications cannot hijack ${resume ? 'resumed' : 'new'} root session`, async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'cweb-dsh-isolation-'));
  const script = path.join(dir, 'mock.mjs'), observed = path.join(dir, 'observed.json');
  await writeFile(script, `#!/usr/bin/env node
import fs from 'node:fs'; import readline from 'node:readline';
const send = m => process.stdout.write(JSON.stringify({jsonrpc:'2.0',...m})+'\\n');
const event = (sessionId,type,data) => send({method:'session.event',params:{sessionId,event:{type,data}}});
let sid, resumed;
readline.createInterface({input:process.stdin}).on('line',line=>{
 const m=JSON.parse(line), reply=result=>send({id:m.id,result});
 if(m.method==='session/resume') resumed=m.params.sessionId;
 if(m.method==='session/query'){
  sid=m.params.sessionId;
  return reply(m.params.contentBlocks.at(-1).text.startsWith('/')
   ?{kind:'command',execution:{commandId:'setup',result:{kind:'success'}}}
   :{kind:'command',execution:{commandId:'root-command'}});
 }
 if(m.method==='session/wait'){
  fs.writeFileSync(${JSON.stringify(observed)},JSON.stringify({sid,resumed}));
  event(sid,'tool/call',{callId:'shared',name:'shell',arguments:{command:'root command'}});
  event('child','tool/call',{callId:'shared',name:'shell',arguments:{command:'child command'}});
  event('child','tool/result',{message:{toolCallId:'shared',content:[{type:'text',text:'child output'}]}});
  event('child','compaction/summary',{compactionId:'child-summary'});
  event('child','assistant/message',{message:{content:[{type:'text',text:'child answer'}]},usage:{inputTokens:999999,outputTokens:1,totalTokens:1000000}});
  send({method:'session.stream',params:{sessionId:'child',frame:{type:'chunk',chunk:{type:'text-delta',text:'child delta'}}}});
  event('child','turn/end',{reason:{kind:'error',error:{message:'child failed'}}});
  send({method:'session.query.completed',params:{sessionId:'child',commandId:'root-command',finishReason:'error',finalResponse:'child completion'}});
  // Longer than terminal grace: an incorrectly accepted child end kills root.
  setTimeout(()=>{
   event(sid,'tool/result',{message:{toolCallId:'shared',content:[{type:'text',text:'root output'}]}});
   event(sid,'assistant/message',{message:{content:[{type:'text',text:'root answer'}]},usage:{inputTokens:100,outputTokens:10,totalTokens:110}});
   event(sid,'compaction/summary',{compactionId:'root-summary'});
   event(sid,'turn/end',{reason:{kind:'completed'}});
   send({method:'session.heartbeat',params:{sessionId:'child'}});
   reply({});
  },500);
  return;
 }
 reply({}); if(m.method==='shutdown')setTimeout(()=>process.exit(0),10);
});
`, { mode: 0o755 });
  const notes = [];
  const bridge = new ExternalAgentBridge({ getStateDir: () => dir,
    env: { PATH: process.env.PATH, HOME: dir, CWEB_DSH_HOME: path.join(dir, '.dsh'), CWEB_DSH_BIN: script,
      CWEB_EXTERNAL_POST_RESULT_GRACE_MS: '100', CWEB_EXTERNAL_STALL_RETRIES: '0' },
    fetchImpl: async () => new Response('{}'), publishNotification: n => notes.push(n),
    createSharedMcp: async () => ({ env: {}, close() {} }),
  });
  t.after(async () => { await bridge.prepareShutdown(); await rm(dir, { recursive: true, force: true }); });
  await bridge.customProviders.save({ id: 'fixture', name: 'Fixture', baseUrl: 'http://127.0.0.1:1/v1', apiKey: 'fixture', models: [{ id: 'model' }] });
  if (resume) {
    const ledger = await bridge.readLedger('t');
    ledger.dshSessionId = 'existing-root';
    await bridge.writeLedger('t', ledger);
  }
  await bridge.startExternalTurn({ threadId: 't', params: { model: 'custom/fixture/model', input: [{ type: 'text', text: 'test' }] },
    codex: { request: async () => ({ thread: { id: 't', cwd: dir, turns: [] } }) }, stateDir: dir });
  const deadline = Date.now() + 8000;
  while (!notes.some(n => n.method === 'turn/completed') && Date.now() < deadline) await delay(20);
  const final = notes.find(n => n.method === 'turn/completed')?.params.turn;
  assert.equal(final?.status, 'completed', 'child terminal notification cannot end parent');
  const native = JSON.parse(await readFile(observed, 'utf8'));
  assert.equal(native.resumed, resume ? 'existing-root' : undefined);
  const ledger = await bridge.readLedger('t');
  assert.equal(ledger.dshSessionId, native.sid, 'next turn must resume the root, not the last child notification');
  const items = ledger.externalTurns.at(-1).items;
  assert.equal(items.find(i => i.type === 'agentMessage')?.text, 'root answer');
  const tool = items.find(i => i.type === 'commandExecution');
  assert.equal(tool.command, 'root command');
  assert.equal(tool.aggregatedOutput, 'root output');
  assert.equal(items.filter(i => i.type === 'contextCompaction').length, 1, 'only native root compaction is shown');
  assert.ok(items.find(i => i.type === 'contextCompaction').id.endsWith(':root-summary'));
  const usage = notes.filter(n => n.method === 'thread/tokenUsage/updated');
  assert.ok(usage.some(n=>n.params.tokenUsage.last?.inputTokens===100));
  assert.equal(usage.filter(n=>n.params.tokenUsage.cleared).length,1,'only root compaction invalidates the context sample');
  assert.ok(usage.filter(n=>!n.params.tokenUsage.cleared).every(n => n.params.tokenUsage.last.inputTokens === 100), 'child usage is not parent context pressure');
});
