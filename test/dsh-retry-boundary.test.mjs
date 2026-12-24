import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { ExternalAgentBridge } from '../src/external-agent-bridge.mjs';

for (const scenario of ['exhausted', 'aborted', 'crash-after-text', 'recovered']) {
  test(`Harness ${scenario}: native retry and terminal states remain authoritative`, async t => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'cweb-dsh-retries-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const script = path.join(dir, 'dsh.mjs'), starts = path.join(dir, 'starts');
    await writeFile(script, `#!/usr/bin/env node
import fs from 'node:fs'; import readline from 'node:readline';
fs.appendFileSync(${JSON.stringify(starts)}, 'start\\n');
const send = m => process.stdout.write(JSON.stringify({jsonrpc:'2.0',...m})+'\\n');
let sid='native';
const event=(type,data)=>send({method:'session.event',params:{sessionId:sid,event:{type,data}}});
readline.createInterface({input:process.stdin}).on('line',line=>{
 const m=JSON.parse(line); const reply=result=>send({id:m.id,result});
 if(m.method==='session/query'){
  sid=m.params.sessionId;
  const text=m.params.contentBlocks.at(-1).text;
  return reply(text.startsWith('/')?{kind:'command',execution:{commandId:'setup',result:{kind:'success'}}}:{kind:'turn'});
 }
 if(m.method==='session/wait'){
  if(${JSON.stringify(scenario)}==='aborted') event('turn/end',{reason:{kind:'aborted',reason:{kind:'disposed'}}});
  else if(${JSON.stringify(scenario)}==='crash-after-text'){
   event('assistant/message',{message:{content:[{type:'text',text:'Working, not finished'}]}});
   return process.exit(2);
  } else {
   event('llm/retry',{retry:3,maxRetries:3,delayMs:25,failure:{code:'TIMEOUT',message:'private provider detail'}});
   if(${JSON.stringify(scenario)}==='recovered'){
    event('assistant/message',{message:{content:[{type:'text',text:'Recovered answer'}]}});
    event('turn/end',{reason:{kind:'completed'}});
   }else event('turn/end',{reason:{kind:'error',error:{message:'pi-ai stream idle timeout after 240000ms'}}});
  }
 }
 reply({}); if(m.method==='shutdown')setTimeout(()=>process.exit(0),10);
});
`, { mode: 0o755 });
    const notes = [];
    const bridge = new ExternalAgentBridge({ getStateDir: () => dir,
      env: { PATH: process.env.PATH, HOME: dir, CWEB_DSH_HOME: path.join(dir, '.dsh'), CWEB_DSH_BIN: script,
        CWEB_EXTERNAL_STREAM_STALL_MS: '2000', CWEB_EXTERNAL_TRANSPORT_BACKOFF_MS: '1' },
      fetchImpl: async () => new Response(JSON.stringify({ data: [{ id: 'fixture' }] })),
      publishNotification: n => notes.push(n), createSharedMcp: async () => ({ env: {}, close() {} }),
    });
    t.after(() => bridge.prepareShutdown());
    await bridge.customProviders.save({ id: 'fixture', name: 'Fixture', baseUrl: 'http://localhost:1234/v1', apiKey: 'fixture-key' });
    await bridge.customProviders.discover('fixture');
    const provider = Object.values(bridge.customProviders.buildDshProviders())[0];
    assert.equal(provider.retryPolicy.maxRetries, 3);
    await bridge.startExternalTurn({ threadId: 't', params: { model: 'custom/fixture/fixture', input: [{ type: 'text', text: 'test' }] },
      codex: { request: async () => ({ thread: { id: 't', cwd: dir, turns: [] } }) }, stateDir: dir });
    const deadline = Date.now() + 8000;
    while (!notes.some(n => n.method === 'turn/completed') && Date.now() < deadline) await new Promise(r => setTimeout(r, 25));
    const turn = notes.find(n => n.method === 'turn/completed')?.params.turn;
    assert.ok(turn, 'must settle');
    assert.equal(turn.status, scenario === 'aborted' ? 'interrupted' : scenario === 'recovered' ? 'completed' : 'failed');
    assert.equal((await readFile(starts, 'utf8')).trim(), 'start', 'no outer replay after the native retry budget');
    if (scenario === 'exhausted' || scenario === 'recovered') {
      const progress = notes.filter(n => n.method === 'turn/progress');
      assert.equal(progress[0].params.progress.code, 'TIMEOUT');
      assert.equal(progress[0].params.progress.retry, 3);
      assert.equal(progress.at(-1).params.progress, null);
      assert.ok(!JSON.stringify(progress).includes('private provider detail'));
    }
  });
}
