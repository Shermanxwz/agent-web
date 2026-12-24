import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm, readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { ExternalAgentBridge } from '../src/external-agent-bridge.mjs';
import { dshHasBackgroundWork } from '../src/dsh-background.mjs';

const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
test('durable active goal without live activation does not claim background execution', () => {
  assert.equal(dshHasBackgroundWork({ goal: { phase: 'active', activation: 'disarmed' } }), false);
  assert.equal(dshHasBackgroundWork({ goal: { phase: 'active', activation: 'armed' } }), true);
  assert.equal(dshHasBackgroundWork({ goal: { phase: 'complete', activation: 'armed' } }), false);
  assert.equal(dshHasBackgroundWork({ jobs: [{ status: 'completed' }] }), false);
  assert.equal(dshHasBackgroundWork({ jobs: [{ status: 'stopping' }] }), true);
});

for (const scenario of ['children', 'goal', 'job', 'stop']) test(`Harness native ${scenario} survives a root round ending`, { timeout: 15000 }, async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'cweb-dsh-background-'));
  const script = path.join(dir, 'mock.mjs'), capture = path.join(dir, 'capture');
  await writeFile(script, `#!/usr/bin/env node
import readline from 'node:readline'; import fs from 'node:fs';
const scenario=${JSON.stringify(scenario)}, capture=${JSON.stringify(capture)};
const send=m=>process.stdout.write(JSON.stringify({jsonrpc:'2.0',...m})+'\\n');
let sid, started=false, ended=false, waiters=[];
const event=(type,data)=>send({method:'session.event',params:{sessionId:sid,event:{type,data}}});
const goal={id:'goal-fixture',objective:'Verify native continuation',phase:'active',activation:'armed',roundsStarted:0,maxGoalRounds:3};
const snapshot=(extra={})=>send({method:'session.background',params:{sessionId:sid,status:'idle',goal:null,jobs:[],...extra}});
readline.createInterface({input:process.stdin}).on('line',line=>{
 const m=JSON.parse(line),reply=result=>send({id:m.id,result});
 if(m.method==='session/query'){
  sid=m.params.sessionId;
  return reply(m.params.contentBlocks.at(-1).text.startsWith('/')?{kind:'command',execution:{result:{kind:'success'}}}:{kind:'turn'});
 }
 if(m.method==='session/wait'){
  if(started){waiters.push(m.id);if(ended)reply({});return}
  started=true;
  event('assistant/message',{message:{content:[{type:'text',text:'First round; work remains'}]}});
  if(scenario==='children'||scenario==='stop'){
   send({method:'subagent.started',params:{parentSessionId:sid,childSessionId:'child'}});
   // Unrelated sessions must not become this thread's background work.
   send({method:'subagent.started',params:{parentSessionId:'unrelated',childSessionId:'foreign'}});
  }
  if(scenario==='goal'){event('goal/change',{operation:'create',goal});snapshot({goal})}
  if(scenario==='job')snapshot({jobs:[{id:'bash-fixture',label:'Short owned job',status:'running',outputBytes:0}]});
  event('turn/end',{reason:{kind:'completed'}});
  send({method:'session.status',params:{sessionId:sid,status:'idle'}});
  if(scenario==='goal'||scenario==='job')reply({});else waiters.push(m.id);
  setTimeout(()=>{
   if(scenario==='stop')return;
   if(scenario==='children')send({method:'subagent.finished',params:{parentSessionId:sid,childSessionId:'child',status:'ok',stopReason:'completed'}});
   if(scenario==='goal'){
    event('turn/start',{turn:2});
    snapshot({status:'running',goal:{...goal,roundsStarted:1}});
    event('assistant/message',{message:{content:[{type:'text',text:'Final goal result'}]}});
    snapshot({goal:{...goal,phase:'complete',activation:'disarmed',roundsStarted:1}});
    event('turn/end',{reason:{kind:'completed'}});
   }
   if(scenario==='job')snapshot({jobs:[{id:'bash-fixture',label:'Short owned job',status:'completed',outputBytes:10}]});
   ended=true;for(const id of waiters)send({id,result:{}});waiters=[];
  },650);
  return;
 }
 if(m.method==='shutdown'){fs.writeFileSync(capture,JSON.stringify({ended}));reply({});setTimeout(()=>process.exit(0),10);return}
 reply({});
});
`, { mode: 0o755 });
  const notes = [];
  const bridge = new ExternalAgentBridge({ getStateDir: () => dir,
    env: { PATH: process.env.PATH, HOME: dir, CWEB_DSH_HOME: path.join(dir, '.dsh'), CWEB_DSH_BIN: script,
      CWEB_EXTERNAL_POST_RESULT_GRACE_MS: '100', CWEB_EXTERNAL_STALL_RETRIES: '0' },
    fetchImpl: async () => new Response('{}'), publishNotification: n => notes.push(n),
    createSharedMcp: async () => ({ env: {}, close() {} }) });
  t.after(async () => { await bridge.prepareShutdown(); await rm(dir, { recursive: true, force: true }); });
  await bridge.customProviders.save({ id: 'fixture', name: 'Fixture', baseUrl: 'http://127.0.0.1:1/v1', apiKey: 'fixture', models: [{ id: 'model' }] });
  await bridge.startExternalTurn({ threadId: 't', params: { model: 'custom/fixture/model', input: [{ type: 'text', text: 'test' }] },
    codex: { request: async () => ({ thread: { id: 't', cwd: dir, turns: [] } }) }, stateDir: dir });
  const startedDeadline = Date.now() + 4000;
  while (!notes.some(n => n.method === 'turn/progress' && n.params.progress?.kind === 'background') && Date.now() < startedDeadline) await delay(15);
  assert.ok(notes.some(n => n.params.progress?.kind === 'background'), 'native work is visible while the parent is idle');
  await delay(200);
  assert.equal(notes.some(n => n.method === 'turn/completed'), false, 'root turn/end must not start terminal cleanup');
  const live = await bridge.readLedger('t');
  assert.equal(live.externalTurns.at(-1).status, 'inProgress', 'refresh preserves live ownership');
  assert.equal(live.externalTurns.at(-1).progress.kind, 'background');
  if (scenario === 'stop') bridge.interruptTurn('t', live.externalTurns.at(-1).id);
  const deadline = Date.now() + 5000;
  while (!notes.some(n => n.method === 'turn/completed') && Date.now() < deadline) await delay(20);
  const final = notes.find(n => n.method === 'turn/completed')?.params.turn;
  assert.equal(final?.status, scenario === 'stop' ? 'interrupted' : 'completed');
  if (scenario !== 'stop') assert.equal(JSON.parse(await readFile(capture, 'utf8')).ended, true);
  assert.equal(final.items.some(i => i.arguments?.childSessionId === 'foreign'), false);
  if (scenario === 'children') assert.equal(final.items.find(i => i.arguments?.childSessionId === 'child').status, 'completed');
  if (scenario === 'goal') {
    assert.deepEqual(final.items.filter(i => i.type === 'agentMessage').map(i => i.text), ['First round; work remains', 'Final goal result']);
    assert.ok(notes.some(n => n.method === 'turn/plan/updated' && n.params.plan[0].step === goalObjective));
  }
});
const goalObjective = 'Verify native continuation';
