import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { ExternalAgentBridge } from '../src/external-agent-bridge.mjs';

for (const scenario of ['slow', 'retry', 'never', 'rejected', 'query-timeout', 'query-rejected', 'no-receipt', 'interrupt']) {
  test(`Harness startup boundary: ${scenario}`, { timeout: 15000 }, async t => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'cweb-dsh-init-'));
    const script = path.join(dir, 'mock.mjs'), logFile = path.join(dir, 'calls');
    const readCalls = async () => (await readFile(logFile, 'utf8').catch(() => '')).trim().split('\n').filter(Boolean).map(JSON.parse);
    let bridge;
    t.after(async () => { await bridge?.prepareShutdown(); await rm(dir, { recursive: true, force: true }); });
    await writeFile(script, `#!/usr/bin/env node
import fs from 'node:fs';import readline from 'node:readline';
const logFile=${JSON.stringify(logFile)},scenario=${JSON.stringify(scenario)};
const old=fs.existsSync(logFile)?fs.readFileSync(logFile,'utf8').trim().split('\\n').filter(Boolean).map(JSON.parse):[];
const boot=old.filter(x=>x.method==='boot').length+1;
const log=m=>fs.appendFileSync(logFile,JSON.stringify(m)+'\\n');log({method:'boot',pid:process.pid});
const send=m=>process.stdout.write(JSON.stringify({jsonrpc:'2.0',...m})+'\\n');let sid='';
readline.createInterface({input:process.stdin}).on('line',line=>{
 const m=JSON.parse(line),reply=result=>send({id:m.id,result});log(m);
 if(m.method==='initialize'){
  if(scenario==='never'||scenario==='interrupt'||(scenario==='retry'&&boot===1))return;
  if(scenario==='rejected')return send({id:m.id,error:{code:-32602,message:'unsupported fixture model'}});
  if(scenario==='slow')return setTimeout(()=>reply({}),400);
 }
 if(m.method==='session/query'){
  sid=m.params.sessionId;const text=m.params.contentBlocks.at(-1).text;
  if(text.startsWith('/'))return reply({kind:'command',execution:{result:{kind:'success'}}});
  if(scenario==='query-timeout')return;
  if(scenario==='query-rejected')return send({id:m.id,error:{code:-32602,message:'rejected prompt'}});
  if(scenario==='no-receipt')return reply({kind:'prompt'});
  return reply({kind:'turn'});
 }
 if(m.method==='session/wait')send({method:'session.event',params:{sessionId:sid,event:{type:'turn/end',data:{reason:{kind:'completed'}}}}});
 reply({});if(m.method==='shutdown')setTimeout(()=>process.exit(0),10);
});
`, { mode: 0o755 });
    const notes = [];
    bridge = new ExternalAgentBridge({ getStateDir: () => dir,
      env: { PATH: process.env.PATH, HOME: dir, CWEB_DSH_HOME: path.join(dir, '.dsh'), CWEB_DSH_BIN: script,
        CWEB_DSH_RPC_TIMEOUT_MS: '250', CWEB_DSH_INITIALIZE_TIMEOUT_MS: '1200',
        CWEB_EXTERNAL_STREAM_STALL_MS: '5000', CWEB_EXTERNAL_PROGRESS_STALL_MS: '10000', CWEB_EXTERNAL_POST_RESULT_GRACE_MS: '100' },
      fetchImpl: async () => new Response('{}'), publishNotification: n => notes.push(n),
      createSharedMcp: async () => ({ env: {}, close() {} }),
    });
    await bridge.customProviders.save({ id: 'fixture', name: 'Fixture', baseUrl: 'http://127.0.0.1:1/v1', apiKey: 'fixture', models: [{ id: 'model' }] });
    if (scenario === 'retry') await bridge.writeLedger('t', { ...bridge.defaultLedger(), dshSessionId: 'existing-session', lastModel: 'custom/fixture/model' });
    const original = 'Unique instruction: preserve this exact request after initialization.';
    const started = await bridge.startExternalTurn({ threadId: 't', params: { model: 'custom/fixture/model', input: [{ type: 'text', text: original }] },
      codex: { request: async () => ({ thread: { id: 't', cwd: dir, turns: [] } }) }, stateDir: dir });
    if (scenario === 'interrupt') {
      const until = Date.now() + 3000;
      while (!(await readCalls()).some(x => x.method === 'initialize') && Date.now() < until) await new Promise(r => setTimeout(r, 20));
      bridge.interruptTurn('t', started.turn.id, dir);
    }
    const until = Date.now() + 8000;
    while (!notes.some(n => n.method === 'turn/completed') && Date.now() < until) await new Promise(r => setTimeout(r, 25));
    const terminal = notes.filter(n => n.method === 'turn/completed');
    assert.equal(terminal.length, 1);
    assert.equal(terminal[0].params.turn.status, ['slow', 'retry'].includes(scenario) ? 'completed' : scenario === 'interrupt' ? 'interrupted' : 'failed');
    const calls = await readCalls(), boots = calls.filter(x => x.method === 'boot');
    assert.equal(boots.length, ['retry', 'never'].includes(scenario) ? 2 : 1);
    const queries = calls.filter(x => x.method === 'session/query' && !x.params.contentBlocks.at(-1).text.startsWith('/'));
    assert.equal(queries.length, ['slow', 'retry', 'query-timeout', 'query-rejected', 'no-receipt'].includes(scenario) ? 1 : 0, 'never duplicate a submitted prompt');
    const saved = await bridge.readLedger('t');
    if (['slow', 'retry'].includes(scenario)) {
      assert.equal(saved.dshSessionId, queries[0].params.sessionId);
      assert.equal(saved.handoffPositions.dsh.sessionId, saved.dshSessionId);
    } else {
      assert.equal(saved.dshSessionId, null, 'a tentative id must not become a resume target');
      assert.equal(saved.lastDshSyncedTurnCount, 0);
      assert.equal(saved.handoffPositions.dsh, undefined);
    }
    if (queries.length) assert.ok(queries[0].params.contentBlocks.at(-1).text.includes(original), 'retry preserves original instruction');
    if (scenario === 'retry') {
      assert.equal(notes.filter(n => n.params?.progress?.code === 'INITIALIZE').length, 1);
      assert.equal(calls.filter(x => x.method === 'session/resume').length, 1);
      assert.equal(queries[0].params.sessionId, 'existing-session', 'keep the existing conversation on startup retry');
    }
    assert.equal(bridge.activeRuns.size, 0);
  });
}
