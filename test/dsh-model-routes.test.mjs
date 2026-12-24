import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { CustomProviderStore, buildDshProvidersConfig, modelsFromUpstream } from '../src/custom-providers.mjs';
import { ExternalAgentBridge } from '../src/external-agent-bridge.mjs';

const catalog = { data: [
  { id: 'gpt-6-astra', supported_endpoint_types: ['openai-response', 'openai-response-compact', 'openai-alpha-search'], reasoning_efforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'] },
  { id: 'gemini-4-argon', supported_endpoint_types: ['gemini', 'openai'] },
  { id: 'colab-flash', supported_endpoint_types: ['openai'] },
  { id: 'dual', supported_endpoint_types: ['openai-response', 'openai'] },
  { id: 'gpt-unknown-without-metadata' },
] };

test('mixed gateway endpoint discovery survives storage and model edits without guessing from names', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'cweb-dsh-routes-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'providers.json');
  let store = new CustomProviderStore({ file, fetchImpl: async () => new Response(JSON.stringify(catalog)) });
  await store.save({ id: 'gateway', name: 'Gateway', baseUrl: 'http://127.0.0.1:1/v1', apiKey: 'fixture' });
  await store.discover('gateway');
  await store.updateModels('gateway', [{ id: 'gpt-6-astra', efforts: ['high'] }]);
  store = new CustomProviderStore({ file });
  const provider = store.get('gateway');
  const routes = store.buildDshProviders();
  assert.deepEqual(routes['cwx_gateway-openai-responses'].models.map(m => m.id), ['gpt-6-astra']);
  assert.equal(routes['cwx_gateway-openai-responses'].api, 'openai-responses');
  assert.equal(routes['cwx_gateway-openai-responses'].apiKeyEnv, 'CWEB_CUSTOM_API_KEY_GATEWAY');
  assert.equal(routes['cwx_gateway-openai-responses'].compat, undefined);
  assert.equal(routes['cwx_gateway-openai-responses'].models[0].reasoningEfforts.off, undefined, 'do not invent unsupported none/off mode');
  assert.deepEqual(routes.cwx_gateway.models.map(m => m.id), ['gemini-4-argon', 'colab-flash', 'dual', 'gpt-unknown-without-metadata']);
  assert.equal(routes.cwx_gateway.api, 'openai-completions');
  const rediscovered = modelsFromUpstream({ data: [{ id: 'gpt-6-astra' }] }, { previousModels: provider.models });
  assert.deepEqual(rediscovered[0].supportedEndpointTypes, catalog.data[0].supported_endpoint_types);
  const changedDefault = buildDshProvidersConfig([{ ...provider, apiFormat: 'openai-responses' }]);
  assert.ok(changedDefault.cwx_gateway.models.some(m => m.id === 'dual'), 'keep an explicitly selected supported protocol');
  assert.equal(changedDefault['cwx_gateway-openai-completions'].api, 'openai-completions');
});

test('actual Harness launch and resume select the native model route while preserving siblings', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'cweb-dsh-route-launch-'));
  const script = path.join(dir, 'mock.mjs'), capture = path.join(dir, 'captures.jsonl');
  await writeFile(script, `#!/usr/bin/env node
import fs from 'node:fs'; import readline from 'node:readline';
const patch=JSON.parse(fs.readFileSync(process.argv[process.argv.indexOf('--patch')+1],'utf8'));
const plugin=patch.flatMap(p=>p.insert||[]).find(p=>p.id==='cweb-turn-bridge');
const repairsResponses=fs.readFileSync(plugin.name,'utf8').includes('installDshResponsesHistory(');
let init,resumed;
readline.createInterface({input:process.stdin}).on('line',line=>{
 const m=JSON.parse(line),reply=result=>process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:m.id,result})+'\\n');
 if(m.method==='initialize')init=m.params;
 if(m.method==='session/resume')resumed=m.params.sessionId;
 if(m.method==='session/query')return reply({kind:'command',execution:{commandId:'setup',result:{kind:'success'}}});
 if(m.method==='session/wait'){
  fs.appendFileSync(${JSON.stringify(capture)},JSON.stringify({patch,init,resumed,repairsResponses,sid:m.params.sessionId})+'\\n');
  process.stdout.write(JSON.stringify({jsonrpc:'2.0',method:'session.event',params:{sessionId:m.params.sessionId,event:{type:'turn/end',data:{reason:{kind:'completed'}}}}})+'\\n');
 }
 reply({}); if(m.method==='shutdown')setTimeout(()=>process.exit(0),10);
});
`, { mode: 0o755 });
  const notes = [];
  const bridge = new ExternalAgentBridge({ getStateDir: () => dir,
    env: { PATH: process.env.PATH, HOME: dir, CWEB_DSH_HOME: path.join(dir, '.dsh'), CWEB_DSH_BIN: script },
    fetchImpl: async () => new Response(JSON.stringify(catalog)), publishNotification: n => notes.push(n),
    createSharedMcp: async () => ({ env: {}, close() {} }),
  });
  t.after(async () => { await bridge.prepareShutdown(); await rm(dir, { recursive: true, force: true }); });
  await bridge.customProviders.save({ id: 'gateway', name: 'Gateway', baseUrl: 'http://127.0.0.1:1/v1', apiKey: 'fixture' });
  await bridge.customProviders.discover('gateway');
  await bridge.setExternalThreadModel('settings', 'custom/gateway/gpt-6-astra', 'ultra');
  assert.equal((await bridge.readLedger('settings')).lastEffort, 'max');
  await bridge.setExternalCollaborationMode('settings', {mode:'plan',settings:{model:'custom/gateway/gpt-6-astra',reasoning_effort:'ultra'}});
  assert.equal((await bridge.readLedger('settings')).externalCollaborationMode.settings.reasoning_effort, 'max');
  const efforts = ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'];
  const spec = bridge.listCustomModelSpecs().find(m => m.model === 'custom/gateway/gpt-6-astra');
  assert.deepEqual(spec.supportedReasoningEfforts.map(e => e.reasoningEffort), efforts.slice(0, -1), 'picker exposes only executable levels');
  for (const effort of efforts) {
    notes.length = 0;
    await bridge.startExternalTurn({ threadId: 't', params: { model: 'custom/gateway/gpt-6-astra', effort, input: [{ type: 'text', text: 'fixture' }] },
      codex: { request: async () => ({ thread: { id: 't', cwd: dir, turns: [] } }) }, stateDir: dir });
    const deadline = Date.now() + 8000;
    while (bridge.activeRuns.size && Date.now() < deadline) await new Promise(r => setTimeout(r, 20));
    assert.equal(notes.find(n => n.method === 'turn/completed')?.params.turn.status, 'completed');
    const expected = effort === 'ultra' ? 'max' : effort;
    const ledger = await bridge.readLedger('t');
    assert.equal(ledger.externalTurns.at(-1).effort, expected);
    assert.equal(ledger.lastEffort, expected, 'persist the actual effort');
  }
  await bridge.startExternalTurn({ threadId: 't', params: { model: 'custom/gateway/colab-flash', input: [{ type: 'text', text: 'fixture' }] },
    codex: { request: async () => ({ thread: { id: 't', cwd: dir, turns: [] } }) }, stateDir: dir });
  const deadline = Date.now() + 8000;
  while (bridge.activeRuns.size && Date.now() < deadline) await new Promise(r => setTimeout(r, 20));
  assert.equal((await bridge.readLedger('t')).externalTurns.at(-1).status, 'completed');
  const runs = (await readFile(capture, 'utf8')).trim().split('\n').map(JSON.parse);
  assert.equal(runs[0].init.provider, 'cwx_gateway-openai-responses');
  assert.deepEqual(runs.slice(0, 6).map(r => r.init.reasoningEffort), ['low', 'medium', 'high', 'xhigh', 'max', 'max']);
  assert.equal(runs.at(-1).init.provider, 'cwx_gateway');
  assert.equal(runs.at(-1).resumed, runs[0].sid, 'switching protocol preserves the same native session');
  for (const run of runs) {
    assert.equal(run.patch.find(p => p.id === 'agent-default-model').config.provider, run.init.provider);
    const routes = run.patch.find(p => p.id === 'llm-pi-ai').config.providers;
    assert.deepEqual(Object.keys(routes),[run.init.provider], 'launch only mounts the selected route');
    assert.equal(routes[run.init.provider].api, run.init.model.startsWith('gpt-') ? 'openai-responses' : 'openai-completions');
    assert.equal(run.repairsResponses, routes[run.init.provider].api === 'openai-responses');
    const policies = run.patch.find(p => p.id === 'compaction-basic').config.modelPolicies;
    assert.ok(policies.some(p => p.provider === run.init.provider && p.model === run.init.model));
  }
});
