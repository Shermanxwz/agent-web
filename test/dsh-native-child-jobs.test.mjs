import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readFile, rm } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { execFileSync } from 'node:child_process';
import { ExternalAgentBridge } from '../src/external-agent-bridge.mjs';

const nativeBinary = ['/usr/local/bin/dsh', '/usr/bin/dsh'].find(p => existsSync(p));
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const until = async (predicate, timeout = 15000) => {
  const deadline = Date.now() + timeout;
  while (!await predicate() && Date.now() < deadline) await delay(25);
  assert.ok(await predicate(), 'condition did not settle before deadline');
};

for (const scenario of ['complete', 'stop']) test(`installed Harness child background job: ${scenario}`, { skip: !nativeBinary, timeout: 45000 }, async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'cweb-native-child-'));
  const extra = path.join(dir, 'fixture.mjs'), patch = path.join(dir, 'patch.json'), binary = path.join(dir, 'dsh');
  const started = path.join(dir, 'started'), release = path.join(dir, 'release'), receipt = path.join(dir, 'receipt');
  await writeFile(extra, `import fs from 'node:fs';
export const name='fixture-child-job';export const inject=['agents','jobs','subagents'];
export function apply(ctx){
 let created=false, jobStarted=false;
 ctx.on('agent/turn-stopping',async({agent,signal})=>{
  if(agent.session.header.origin==='subagent'||created)return;
  created=true;
  await ctx.subagents.startActivation({provider:'spawn',label:'Isolated child job fixture',request:{parent:agent,prompt:[{type:'text',text:'CHILD_LIFECYCLE_TEST: acknowledge this isolated fixture.'}]},signal,delivery:'parent'});
 });
 ctx.on('session/event',(session,event)=>{
  if(session.header.origin!=='subagent'||event.type!=='request/header'||jobStarted)return;
  jobStarted=true;
  ctx.jobs.start({kind:'bash',label:'Isolated child background job',owner:session.id,run(job){
   let finish;const done=new Promise(r=>finish=r);
   const timer=setInterval(()=>{if(fs.existsSync(${JSON.stringify(release)})){clearInterval(timer);job.append('child job result remains readable');fs.writeFileSync(${JSON.stringify(receipt)},'completed');finish({status:'completed'})}},25);
   fs.writeFileSync(${JSON.stringify(started)},JSON.stringify({sessionId:session.id,pid:process.pid}));
   return {done,cancel(){clearInterval(timer);fs.writeFileSync(${JSON.stringify(receipt)},'killed');finish({status:'killed'})}};
  }});
 });
}
`);
  execFileSync(process.execPath, ['--check', extra]);
  await writeFile(patch, JSON.stringify([{ insert: [{ id: 'fixture-child-job', name: extra }] }]));
  await writeFile(binary, `#!/bin/sh\nexec ${nativeBinary} "$@" --patch '${patch}' 2>'${path.join(dir, 'stderr')}'\n`, { mode: 0o755 });
  const requests = [];
  const server = http.createServer(async (req, res) => {
    const chunks = []; for await (const c of req) chunks.push(c);
    if (!req.url.includes('chat/completions')) { res.setHeader('content-type', 'application/json'); res.end('{"data":[]}'); return; }
    const body = JSON.parse(Buffer.concat(chunks).toString());
    requests.push(body.messages);
    const child = JSON.stringify(body.messages).includes('CHILD_LIFECYCLE_TEST');
    const content = child ? 'Child response: work submitted.' : 'Parent response: delegation submitted.';
    res.setHeader('content-type', 'text/event-stream');
    const base = { id: 'fixture', object: 'chat.completion.chunk', model: body.model, created: Math.floor(Date.now() / 1000) };
    res.write('data: ' + JSON.stringify({ ...base, choices: [{ index: 0, delta: { role: 'assistant', content }, finish_reason: null }] }) + '\n\n');
    res.write('data: ' + JSON.stringify({ ...base, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } }) + '\n\n');
    res.end('data: [DONE]\n\n');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const notes = [];
  const bridge = new ExternalAgentBridge({ getStateDir: () => dir,
    env: { PATH: process.env.PATH, HOME: dir, CWEB_DSH_HOME: path.join(dir, '.dsh'), CWEB_DSH_BIN: binary, CWEB_EXTERNAL_POST_RESULT_GRACE_MS: '100', CWEB_EXTERNAL_STALL_RETRIES: '0' },
    fetchImpl: async () => new Response('{}'), publishNotification: n => notes.push(n), createSharedMcp: async () => ({ env: {}, close() {} }) });
  t.after(async () => { await bridge.prepareShutdown(); server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); await rm(dir, { recursive: true, force: true }); });
  await bridge.customProviders.save({ id: 'fixture', name: 'Fixture', baseUrl: `http://127.0.0.1:${server.address().port}/v1`, apiKey: 'synthetic', models: [{ id: 'fixture-model', contextWindow: 32768 }] });
  await bridge.startExternalTurn({ threadId: 'fixture', params: { model: 'custom/fixture/fixture-model', input: [{ type: 'text', text: 'Verify native child lifecycle.' }] }, codex: { request: async () => ({ thread: { id: 'fixture', cwd: dir, turns: [] } }) }, stateDir: dir });
  await until(() => existsSync(started) || notes.some(n => n.method === 'turn/completed'));
  assert.ok(existsSync(started), (await readFile(path.join(dir,'stderr'),'utf8').catch(()=> ''))+' '+JSON.stringify(notes.find(n => n.method === 'turn/completed')?.params.turn));
  await delay(1200);
  assert.equal(existsSync(receipt), false, 'child final response must not tear down its running job');
  assert.equal(notes.some(n => n.method === 'turn/completed'), false);
  const live = await bridge.readLedger('fixture');
  assert.equal(live.externalTurns.at(-1).status, 'inProgress');
  if (scenario === 'stop') bridge.interruptTurn('fixture', live.externalTurns.at(-1).id);
  else await writeFile(release, 'release');
  await until(() => notes.some(n => n.method === 'turn/completed'));
  const runtime = JSON.parse(await readFile(started, 'utf8'));
  await until(() => { try { process.kill(runtime.pid, 0); return false; } catch (error) { if (error.code === 'ESRCH') return true; throw error; } });
  // Stop may terminate the runtime before its JS cleanup writes a receipt.
  // Verify that the owner is gone and never claim successful job completion.
  if (scenario === 'stop') assert.notEqual(await readFile(receipt, 'utf8').catch(error => { if (error.code === 'ENOENT') return null; throw error; }), 'completed');
  else assert.equal(await readFile(receipt, 'utf8'), 'completed');
  const final = notes.find(n => n.method === 'turn/completed').params.turn;
  assert.equal(final.status, scenario === 'stop' ? 'interrupted' : 'completed', final.error?.message);
  if (scenario === 'complete') {
    assert.ok(final.items.some(i => i.tool === 'subagent' && i.status === 'completed'));
    assert.ok(requests.some(messages => JSON.stringify(messages).includes('child job result remains readable')), 'native job notification must deliver its unread result to the model');
  }
});
