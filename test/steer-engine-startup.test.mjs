import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { ExternalAgentBridge } from '../src/external-agent-bridge.mjs';

const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(check) {
  const until = Date.now() + 8000;
  while (Date.now() < until) { if (await check()) return; await delay(10); }
  assert.fail('synthetic engine did not reach its expected state');
}

for (const engine of ['dsh', 'agy']) for (const timing of engine === 'dsh' ? ['startup', 'after-initialize', 'running'] : ['startup', 'running']) {
  test(`${engine}: normal first ${timing} direction reaches the child exactly once`, { timeout: 15000 }, async t => {
    const dir = await mkdtemp(path.join(os.tmpdir(), `cweb-${engine}-${timing}-`));
    const binary = path.join(dir, 'fixture.mjs'), capture = path.join(dir, 'queries.jsonl'), initializedFile = path.join(dir, 'initialized');
    const dsh = `
import fs from 'node:fs';import readline from 'node:readline';
const send=m=>process.stdout.write(JSON.stringify({jsonrpc:'2.0',...m})+'\\n');let sid='',text='',resumed='';
readline.createInterface({input:process.stdin}).on('line',line=>{
 const m=JSON.parse(line),reply=result=>send({id:m.id,result});
 if(m.method==='session/resume')resumed=m.params.sessionId;
 if(m.method==='session/query'){
   sid=m.params.sessionId;text=m.params.contentBlocks.at(-1).text;
   if(text.startsWith('/')){
     const done=()=>reply({kind:'command',execution:{commandId:'setup',result:{kind:'success'}}});
     if(${JSON.stringify(timing)}==='after-initialize'&&!fs.existsSync(${JSON.stringify(initializedFile)})&&text.startsWith('/permission')){
       fs.writeFileSync(${JSON.stringify(initializedFile)},'initialized');setTimeout(done,10000);return;
     }
     return done();
   }
   fs.appendFileSync(${JSON.stringify(capture)},JSON.stringify({sid,resumed,text,images:m.params.contentBlocks.filter(part=>part.type==='image').length})+'\\n');
   reply({kind:'prompt',messageId:'accepted'});
   send({method:'session.stream',params:{sessionId:sid,frame:{type:'chunk',chunk:{type:'text-delta',text:'fixture-working'}}}});return;
 }
 if(m.method==='session/wait'){
   if(!text.includes('DIRECTION_FIXTURE'))return;
   send({method:'session.event',params:{sessionId:sid,event:{type:'turn/end',data:{reason:{kind:'completed'}}}}});
 }
 reply({});if(m.method==='shutdown')process.exit(0);
});`;
    const agy = `
import fs from 'node:fs';const args=process.argv.slice(2),text=args.at(-1),i=args.indexOf('--conversation');
const resumed=i>=0?args[i+1]:'',sid=resumed||'synthetic-agy-session';
fs.appendFileSync(${JSON.stringify(capture)},JSON.stringify({sid,resumed,text})+'\\n');
console.log(JSON.stringify({type:'init',conversation_id:sid}));
console.log(JSON.stringify({type:'step_update',step_type:'thinking',thinking_delta:'fixture-working'}));
if(text.includes('DIRECTION_FIXTURE'))console.log(JSON.stringify({type:'result',conversation_id:sid,output:'Synthetic adjusted completion'}));
else setInterval(()=>{},1000);`;
    await writeFile(binary, `#!${process.execPath}\n${engine === 'dsh' ? dsh : agy}`, { mode: 0o700 });
    let pauseNextRead = false, releaseStartup;
    const gate = new Promise(resolve => { releaseStartup = resolve; });
    const notes = [];
    const bridge = new ExternalAgentBridge({ getStateDir: () => dir,
      env: { PATH: process.env.PATH, HOME: dir, CWEB_DSH_HOME: path.join(dir, '.dsh'), CWEB_DSH_BIN: binary, CWEB_AGY_BIN: binary, CWEB_EXTERNAL_STALL_RETRIES: '0', CWEB_EXTERNAL_AGENTS: '0' },
      fetchImpl: async () => new Response('{}'), createSharedMcp: async () => ({ env: {}, close() {} }),
      publishNotification: note => { notes.push(structuredClone(note)); if (timing === 'startup' && note.method === 'turn/started') pauseNextRead = true; },
    });
    const read = bridge.readLedger.bind(bridge);
    bridge.readLedger = async (...args) => { const pause = pauseNextRead; pauseNextRead = false; const ledger = await read(...args); if (pause) await gate; return ledger; };
    t.after(async () => { releaseStartup(); await bridge.prepareShutdown(); await rm(dir, { recursive: true, force: true }); });
    let model = 'agy/synthetic';
    if (engine === 'dsh') {
      bridge.resolveBinaries = () => ({ dshBin: binary });
      await bridge.customProviders.save({ id: 'fixture', name: 'Fixture', baseUrl: 'http://127.0.0.1:1/v1', apiKey: 'fixture', models: [{ id: 'model' }] });
      model = 'custom/fixture/model';
    } else {
      bridge.resolveBinaries = () => ({ agyBin: binary }); bridge.isAgyAuthenticated = () => true;
      bridge.ensureOfficialAgyModelCatalog = async () => null; bridge.createAgyTranscriptTailer = () => ({ sync: async () => null });
    }
    await bridge.enqueuePrompt('t', { id: 'direction-1', clientUserMessageId: 'direction-1', model,
      text: 'DIRECTION_FIXTURE', input: [{ type: 'text', text: 'DIRECTION_FIXTURE' }] }, dir);
    const originalInput = [{ type: 'text', text: 'ORIGINAL_FIXTURE' }, ...(engine === 'dsh' ? [{ type: 'image', url: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/f3sAAAAASUVORK5CYII=' }] : [])];
    const started = await bridge.startExternalTurn({ threadId: 't', params: { model, clientUserMessageId: 'original', input: originalInput },
      codex: { request: async () => ({ thread: { id: 't', cwd: dir, turns: [] } }) }, stateDir: dir });
    const rows = async () => { try { return (await readFile(capture, 'utf8')).trim().split('\n').filter(Boolean).map(JSON.parse); } catch { return []; } };
    if (timing === 'startup') {
      assert.equal(bridge.activeTurn('t', dir).acceptSteer, null);
      setTimeout(releaseStartup, 20);
    } else if (timing === 'after-initialize') {
      await until(async () => { try { return Boolean(await readFile(initializedFile, 'utf8')); } catch { return false; } });
      await delay(1150); // Cross the bridge's one-second checkpoint interval.
      assert.equal((await read('t', dir, { readonly: true })).dshSessionId, null);
      assert.equal((await rows()).length, 0, 'initialize/permission setup precedes any original user query');
    } else await until(async () => (await rows()).length === 1 && bridge.activeTurn('t', dir)?.sessionId);
    const first = await bridge.steerActiveTurnFromQueue('t', 'direction-1', dir);
    assert.equal(first.steered, true); assert.equal(first.turnId, started.turn.id);
    const duplicate = await bridge.steerActiveTurnFromQueue('t', 'direction-1', dir);
    assert.equal(duplicate.steered, true); assert.equal(duplicate.turnId, first.turnId);
    await until(() => notes.some(note => note.method === 'turn/completed'));
    const runs = await rows();
    if (timing === 'after-initialize') {
      assert.equal(runs[0].resumed, '', 'the interrupted setup never acknowledged a user message');
      assert.equal((await read('t', dir)).dshSessionId, runs[0].sid);
    }
    assert.equal(runs.filter(row => row.text.includes('DIRECTION_FIXTURE')).length, 1);
    assert.equal(runs.map(row => row.text).join('\n').split('DIRECTION_FIXTURE').length - 1, 1);
    assert.equal(runs.map(row => row.text).join('\n').split('ORIGINAL_FIXTURE').length - 1, 1, 'the original input must not be dropped or resent by a startup pivot');
    if (engine === 'dsh') assert.equal(runs.reduce((n, row) => n + row.images, 0), 1, 'the original image is delivered once, including initialize-before-query pivots');
    const final = notes.find(note => note.method === 'turn/completed').params.turn;
    assert.equal(final.id, started.turn.id); assert.equal(final.status, 'completed');
    assert.equal(final.items.filter(item => item.type === 'userMessage').length, 2);
    assert.equal((await bridge.getQueuedPrompts('t', dir)).length, 0);
  });
}
