import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  CustomProviderStore,
  buildDshCompactionConfig,
  buildDshProvidersConfig,
  dshColabPolicy,
  dshModelEfforts,
  isCustomModel,
  modelsFromUpstream,
  normalizeEfforts,
  parseCustomModel,
  publicProvider,
  resolveDshModelEffort,
} from '../src/custom-providers.mjs';
import { ExternalAgentBridge, isExternalModel, parseExternalModel, resolveExternalStreamStallMs } from '../src/external-agent-bridge.mjs';

function tmpDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cweb-custom-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

const FIXTURE_MODELS = {
  object: 'list',
  data: [
    { id: 'gpt-5.5', object: 'model', capabilities: { reasoning: { status: 'supported', source: 'upstream', efforts: ['high', 'low', 'medium', 'xhigh'] } } },
    { id: 'deepseek-chat', object: 'model', capabilities: { reasoning: { status: 'unsupported', source: 'upstream', efforts: [] } } },
    { id: 'qwen/qwen3', object: 'model', capabilities: { reasoning: { status: 'unknown', source: 'not_discovered', efforts: [], reason: 'not_discovered' } }, context_length: 131072 },
    { id: 'bad#variant', object: 'model' },
    { id: 'gpt-5.5', object: 'model' },
  ],
};

test('custom model ids parse into DeepSeek Harness (dsh) provider/model references', () => {
  assert.equal(isCustomModel('custom/napi/gpt-5.5'), true);
  assert.equal(isCustomModel('custom/napi/'), false);
  assert.equal(isCustomModel('custom//x'), false);
  assert.deepEqual(parseCustomModel('custom/napi/qwen/qwen3'), {
    providerId: 'napi',
    modelId: 'qwen/qwen3',
  });
  assert.equal(isExternalModel('custom/napi/gpt-5.5'), true);
  const parsed = parseExternalModel('custom/napi/gpt-5.5');
  assert.equal(parsed.engine, 'dsh');
  assert.equal(parsed.platform, 'custom');
  assert.equal(parsed.providerId, 'napi');
  assert.equal(parsed.rawModel, 'gpt-5.5');
  assert.deepEqual(normalizeEfforts(['HIGH', 'low', { effort: 'medium' }, 'low', 'bad effort']), ['low', 'medium', 'high']);
});

test('upstream discovery reads compatible reasoning capabilities and falls back for unknown models', () => {
  const models = modelsFromUpstream(FIXTURE_MODELS, { defaultEfforts: ['low', 'high'] });
  assert.deepEqual(models.map((m) => m.id), ['gpt-5.5', 'deepseek-chat', 'qwen/qwen3']);
  assert.deepEqual(models[0].efforts, ['low', 'medium', 'high', 'xhigh']);
  assert.equal(models[0].effortSource, 'upstream');
  assert.deepEqual(models[1].efforts, []);
  assert.equal(models[1].effortSource, 'none');
  assert.deepEqual(models[2].efforts, ['low', 'high']);
  assert.equal(models[2].effortSource, 'default');
  assert.equal(models[2].contextWindow, 131072);

  const manual = modelsFromUpstream(FIXTURE_MODELS, {
    defaultEfforts: ['low', 'high'],
    previousModels: [{ id: 'qwen/qwen3', efforts: ['minimal'], effortSource: 'manual', enabled: false, displayName: 'Qwen 3' }],
  });
  const qwen = manual.find((m) => m.id === 'qwen/qwen3');
  assert.deepEqual(qwen.efforts, ['minimal']);
  assert.equal(qwen.enabled, false);
  assert.equal(qwen.displayName, 'Qwen 3');
  assert.throws(() => modelsFromUpstream({ nope: true }), /不是模型列表/);
});

test('provider store keeps keys private, discovers upstream models and preserves user preferences', async (t) => {
  const dir = tmpDir(t);
  const requests = [];
  const store = new CustomProviderStore({
    file: path.join(dir, 'state', 'custom-providers.json'),
    fetchImpl: async (url, init) => {
      requests.push({ url, auth: init.headers.authorization });
      return jsonResponse(FIXTURE_MODELS);
    },
  });
  await assert.rejects(store.save({ id: 'Bad Id', baseUrl: 'http://x/v1', apiKey: 'k' }), /提供商 ID/);
  await assert.rejects(store.save({ id: 'napi', baseUrl: 'ftp://x', apiKey: 'k' }), /http/);
  await assert.rejects(store.save({ id: 'napi', baseUrl: Object.assign(new URL('http://x/v1'), { username: 'u', password: 'p' }).href, apiKey: 'k' }), /用户名或密码/);
  await assert.rejects(store.save({ id: 'napi', baseUrl: 'http://x/v1' }), /API Key/);

  await store.save({ id: 'napi', name: 'Fixture API', baseUrl: 'http://127.0.0.1:18812/v1/', apiKey: 'sk-xxxxxxxx3456', defaultEfforts: ['low', 'high'] });
  const file = path.join(dir, 'state', 'custom-providers.json');
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  const pub = store.listPublic()[0];
  assert.equal(pub.apiKey, undefined);
  assert.equal(pub.hasApiKey, true);
  assert.equal(pub.apiKeyHint, 'sk-••••3456');
  assert.equal(JSON.stringify(publicProvider(store.get('napi'))).includes('sk-xxxxxxxx3456'), false);

  const discovered = await store.discover('napi');
  assert.deepEqual(requests, [{ url: 'http://127.0.0.1:18812/v1/models', auth: 'Bearer sk-xxxxxxxx3456' }]);
  assert.equal(discovered.models.length, 3);

  // Editing without a key keeps the stored one; changing the base URL requires a new key.
  await store.save({ id: 'napi', name: 'Renamed', baseUrl: 'http://127.0.0.1:18812/v1' });
  assert.equal(store.get('napi').apiKey, 'sk-xxxxxxxx3456');
  assert.equal(store.get('napi').models.length, 3);
  await assert.rejects(store.save({ id: 'napi', baseUrl: 'https://elsewhere.example/v1' }), /重新填写 API Key/);

  await store.updateModels('napi', [{ id: 'deepseek-chat', enabled: false }, { id: 'qwen/qwen3', efforts: ['medium', 'high'] }]);
  const qwen = store.get('napi').models.find((m) => m.id === 'qwen/qwen3');
  assert.deepEqual(qwen.efforts, ['medium', 'high']);
  assert.equal(qwen.effortSource, 'manual');

  await store.remove('napi');
  const failing = new CustomProviderStore({ file: path.join(dir, 'f.json'), fetchImpl: async () => jsonResponse({ error: 'no' }, 401) });
  await failing.save({ id: 'x', baseUrl: 'http://127.0.0.1:1/v1', apiKey: 'k' });
  await assert.rejects(failing.discover('x'), /HTTP 401，请检查 API Key/);
});

test('bridge lists custom models with upstream efforts and routes execution through DeepSeek Harness (dsh)', async (t) => {
  const dir = tmpDir(t);
  const fakeDsh = path.join(dir, 'dsh');
  fs.writeFileSync(fakeDsh, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  const bridge = new ExternalAgentBridge({
    getStateDir: () => path.join(dir, 'state'),
    fetchImpl: async () => jsonResponse(FIXTURE_MODELS),
    env: { PATH: process.env.PATH, HOME: dir, CWEB_DSH_BIN: fakeDsh, CWEB_AGY_BIN: '' },
  });
  t.after(() => bridge.prepareShutdown?.().catch(() => {}));
  await bridge.customProviders.save({ id: 'napi', name: 'Fixture API', baseUrl: 'http://127.0.0.1:18812/v1', apiKey: 'sk-test-123456', defaultEfforts: [] });
  await bridge.customProviders.discover('napi');

  const models = bridge.listModels().filter((m) => m.model.startsWith('custom/'));
  assert.deepEqual(models.map((m) => m.model), ['custom/napi/gpt-5.5', 'custom/napi/deepseek-chat', 'custom/napi/qwen/qwen3']);
  assert.equal(models[0].displayName, 'gpt-5.5 (Fixture API)');
  assert.deepEqual(models[0].supportedReasoningEfforts.map((e) => e.reasoningEffort), ['low', 'medium', 'high', 'xhigh']);
  assert.equal(models[0].defaultReasoningEffort, 'high');
  assert.deepEqual(models[1].supportedReasoningEfforts, []);
  assert.equal(models[2].contextWindow, 131072);

  const status = bridge.getExternalAuthStatus().custom;
  assert.equal(status.runnerEngine, 'dsh');
  assert.equal(status.runnerInstalled, true);
  assert.equal(status.runnerAuthenticated, true);
  assert.equal(status.providers[0].apiKey, undefined);

  const dshProviders = bridge.customProviders.buildDshProviders();
  assert.equal(dshProviders.cwx_napi.api, 'openai-completions');
  assert.equal(dshProviders.cwx_napi.baseURL, 'http://127.0.0.1:18812/v1');
  assert.equal(dshProviders.cwx_napi.apiKeyEnv, 'CWEB_CUSTOM_API_KEY_NAPI');
  assert.equal(dshProviders.cwx_napi.defaultMaxTokens, 65536);
  assert.equal(dshProviders.cwx_napi.streamIdleTimeoutMs, 240_000);
  assert.equal(dshProviders.cwx_napi.retryPolicy?.mode, 'normal');
  assert.equal(dshProviders.cwx_napi.retryPolicy?.maxRetries, 3);
  assert.equal(dshProviders.cwx_napi.retryPolicy?.backoff?.maxDelayMs, 45000);
  assert.deepEqual(dshProviders.cwx_napi.compat, { supportsUsageInStreaming: true });
  assert.equal(dshProviders.cwx_napi.models.find((m) => m.id === 'qwen/qwen3')?.maxTokens, 32768);
  assert.equal(dshProviders.cwx_napi.models.find((m) => m.id === 'gpt-5.5')?.maxTokens, undefined);
  assert.deepEqual(bridge.customProviders.launch(parseExternalModel('custom/napi/gpt-5.5')).env, { CWEB_CUSTOM_API_KEY_NAPI: 'sk-test-123456' });

  const compactionCfg = buildDshCompactionConfig(dshProviders);
  assert.equal(compactionCfg.auto, true);
  const qwenPolicy = compactionCfg.modelPolicies.find((p) => p.model === 'qwen/qwen3');
  assert.ok(qwenPolicy);
  assert.equal(qwenPolicy.thresholdRatio, 0.625);
  assert.equal(qwenPolicy.retainTokens, 28672);

  assert.equal(await bridge.prepareCustomModelRun(parseExternalModel('custom/napi/gpt-5.5'), 'XHIGH'), 'xhigh');
  await assert.rejects(bridge.prepareCustomModelRun(parseExternalModel('custom/napi/gpt-5.5'), 'max'), { code: 'CUSTOM_EFFORT_UNSUPPORTED' });
  assert.equal(await bridge.prepareCustomModelRun(parseExternalModel('custom/napi/deepseek-chat'), 'high'), '');
  await assert.rejects(bridge.prepareCustomModelRun(parseExternalModel('custom/other/gpt'), 'high'), { code: 'CUSTOM_PROVIDER_NOT_FOUND' });
  await assert.rejects(bridge.prepareCustomModelRun(parseExternalModel('custom/napi/missing'), 'high'), { code: 'CUSTOM_MODEL_NOT_FOUND' });
});

test('Gemini context window and input modalities come from the model document', () => {
  const discovered = modelsFromUpstream({
    data: [{ id: 'gemini-4-carbon', inputTokenLimit: 1048576, input_modalities: ['text','image'], supported_reasoning_levels: ['low', 'medium', 'high'] }],
  });
  assert.equal(discovered[0].id, 'gemini-4-carbon');
  assert.equal(discovered[0].contextWindow, 1048576);
  assert.equal(discovered[0].image, true);
});

test('Colab budgets apply to the selected turn only, with bounded native retries', () => {
  const localIds = ['colab-flash', 'colab-daily', 'colab-max'];
  const providers = ['colab', 'other'].map(id => ({ id, preset: id === 'colab' ? 'colab' : '', name: id, apiKey: 'test-key',
    baseUrl: 'http://127.0.0.1:1234/v1', apiFormat: 'openai-completions',
    models: [...localIds.map(id => ({ id, contextWindow: id === 'colab-flash' ? 262144 : 131072, efforts: ['high'] })),
      { id: 'gemini-4-argon', contextWindow: 1048576 }],
  }));
  const normal = buildDshProvidersConfig(providers);
  for (const id of localIds) {
    const model = `custom/colab/${id}`, parsed = parseExternalModel(model);
    const snapshot = buildDshProvidersConfig(providers, parsed), policy = dshColabPolicy(id);
    assert.equal(snapshot.cwx_colab.streamIdleTimeoutMs, policy.streamIdleTimeoutMs);
    assert.equal(snapshot.cwx_colab.timeoutMs, 1_800_000);
    assert.equal(snapshot.cwx_colab.retryPolicy.maxRetries, 1);
    assert.deepEqual(snapshot.cwx_other, normal.cwx_other, 'another provider is untouched');
    assert.deepEqual(buildDshProvidersConfig(providers), normal, 'no mutation of shared provider config');
    assert.ok(resolveExternalStreamStallMs({ model, effort: 'low', hasResumableSession: true }) > policy.streamIdleTimeoutMs);
    assert.equal(resolveExternalStreamStallMs({ model, envStallMs: '1234' }), 1234);
    assert.ok(policy.progressStallMs >= policy.streamIdleTimeoutMs * 2 + 45_000);
    assert.ok(policy.progressStallMs <= 1_200_000);
  }
  assert.deepEqual(buildDshProvidersConfig(providers, parseExternalModel('custom/colab/gemini-4-argon')), normal);
  assert.equal(dshColabPolicy('colab-flash-copy'), null);
  assert.equal(normal.cwx_colab.streamIdleTimeoutMs, 240_000);
  assert.equal(normal.cwx_colab.retryPolicy.maxRetries, 3);
});

test('local native compaction uses model capacity, independently of inference wait budgets', () => {
  const ids = ['colab-flash', 'colab-daily', 'colab-max'];
  const providers = buildDshProvidersConfig([{ id: 'colab', preset: 'colab', name: 'Colab', apiKey: 'test-key',
    baseUrl: 'http://localhost/v1', apiFormat: 'openai-completions', models: [
      ...ids.map(id => ({ id, contextWindow: id === 'colab-flash' ? 262144 : 131072 })),
      { id: 'gemini-4-argon', contextWindow: 1048576 },
    ],
  }]);
  const config = buildDshCompactionConfig(providers);
  for (const id of ids) {
    const entry = providers.cwx_colab.models.find(m => m.id === id);
    const policy = config.modelPolicies.find(p => p.model === id);
    const target = Math.min(Math.floor(entry.contextWindow * 0.72), entry.contextWindow - entry.maxTokens - 16384);
    assert.ok(Math.abs(entry.contextWindow * policy.thresholdRatio - target) < 32);
    assert.ok(policy.retainTokens >= 8192 && policy.retainTokens < target);
    // Mirror the native pressure calculation: output reservation and headroom
    // remain available, but 32k/64k histories must no longer trigger summaries.
    const threshold = Math.floor(Math.min(entry.contextWindow * policy.thresholdRatio,
      entry.contextWindow - entry.maxTokens - policy.headroomTokens));
    assert.ok(threshold > 64000);
    assert.ok(threshold >= entry.contextWindow * 0.6, 'local models retain at least 60% before pressure compaction');
    assert.ok(threshold + entry.maxTokens + policy.headroomTokens <= entry.contextWindow);
    if (id === 'colab-flash') {
      assert.ok(threshold > 180000 && threshold < 190000);
      assert.ok(66814 < threshold, 'observed User turn must not compact at 66,814 tokens');
    }
    assert.equal(entry.contextWindow, id === 'colab-flash' ? 262144 : 131072);
    assert.equal(entry.maxTokens, 32768);
    assert.equal(policy.summarizationProvider, undefined, 'local summaries stay on the selected model');
    assert.equal(policy.summarizationModel, undefined);
  }
  const cloud = config.modelPolicies.find(p => p.model === 'gemini-4-argon');
  assert.ok(Math.abs(cloud.thresholdRatio * 1048576 - 96000) < 64);
  assert.equal(cloud.retainTokens, 19200);
});

test('non-Gemini 500k–1M Harness routes compact at up to 500k instead of inheriting the 96k Gemini Vertex cap', () => {
  const providers = buildDshProvidersConfig([{
    id: 'gateway',
    name: 'Harness',
    apiKey: 'test-key',
    baseUrl: 'http://127.0.0.1:18812/v1',
    apiFormat: 'openai-completions',
    models: [
      { id: 'deepseek-flash', contextWindow: 1048576, supportedEndpointTypes: ['openai'] },
      { id: 'deepseek-v4-pro', contextWindow: 1048576, supportedEndpointTypes: ['openai'] },
      { id: 'gpt-6.2-sol', contextWindow: 500000, supportedEndpointTypes: ['openai-response'] },
      { id: 'gemini-4-carbon', contextWindow: 1048576, supportedEndpointTypes: ['gemini', 'openai'] },
    ],
  }]);
  const config = buildDshCompactionConfig(providers);
  const dsFlash = config.modelPolicies.find((p) => p.model === 'deepseek-flash');
  const dsPro = config.modelPolicies.find((p) => p.model === 'deepseek-v4-pro');
  const gpt62 = config.modelPolicies.find((p) => p.model === 'gpt-6.2-sol');
  const gemini = config.modelPolicies.find((p) => p.model === 'gemini-4-carbon');

  assert.ok(Math.abs(dsFlash.thresholdRatio * 1048576 - 500000) < 128);
  assert.equal(dsFlash.retainTokens, 100000);
  assert.ok(Math.abs(dsPro.thresholdRatio * 1048576 - 500000) < 128);
  assert.equal(dsPro.retainTokens, 100000);

  assert.ok(Math.abs(gpt62.thresholdRatio * 500000 - 360000) < 128);
  assert.equal(gpt62.retainTokens, 54000);

  assert.ok(Math.abs(gemini.thresholdRatio * 1048576 - 96000) < 64);
  assert.equal(gemini.retainTokens, 19200);

  // Explicit user early-compaction ceiling still overrides the 500k default cleanly.
  const capped = buildDshCompactionConfig(providers, { enabled: true, thresholdTokens: 200000 });
  const cappedDs = capped.modelPolicies.find((p) => p.model === 'deepseek-flash');
  assert.ok(Math.abs(cappedDs.thresholdRatio * 1048576 - 200000) < 64);
  assert.ok(cappedDs.retainTokens < 200000 && cappedDs.maxTokens + cappedDs.retainTokens < 200000);
});

test('Responses native compaction reserves room for opaque reasoning without lowering the trigger', () => {
  const base = { models: [{ id: 'gpt-6-astra', contextWindow: 272000, maxTokens: 65536 }] };
  const responses = buildDshCompactionConfig({ route: { ...base, api: 'openai-responses' } }).modelPolicies[0];
  const completions = buildDshCompactionConfig({ route: { ...base, api: 'openai-completions' } }).modelPolicies[0];
  assert.equal(responses.thresholdRatio, completions.thresholdRatio);
  assert.ok(responses.thresholdRatio >= 0.6);
  assert.ok(responses.retainTokens < completions.retainTokens / 2);
  assert.ok(responses.retainTokens >= 28000);
});

test('early Harness compaction uses the native model window and valid retention even at the UI minimum', () => {
  const target = { provider:'deepseek-official', model:'deepseek-v4-pro', contextWindow:1048576 };
  const native = buildDshCompactionConfig({}, { enabled:true, thresholdTokens:200000 }, target);
  assert.equal(native.modelPolicies[0].thresholdRatio * target.contextWindow, 200000);
  assert.equal(buildDshCompactionConfig({}, { enabled:false, thresholdTokens:1000 }, target).modelPolicies, undefined);
  for (const limit of [1000, 8000, 16000, 48000, 200000]) {
    const config = buildDshCompactionConfig({ route:{api:'openai-responses',models:[{id:'model',contextWindow:262144,maxTokens:32768}]} }, {enabled:true,thresholdTokens:limit},target);
    assert.ok(config.retainRatio < config.thresholdRatio, 'native config must not reject default retention');
    for (const policy of config.modelPolicies) {
      const window = policy.provider === 'route' ? 262144 : target.contextWindow;
      const threshold = Math.floor(policy.thresholdRatio * window);
      assert.ok(threshold <= limit && threshold > 0);
      assert.ok(policy.retainTokens < threshold && policy.retainTokens > 0);
      assert.ok(policy.maxTokens + policy.retainTokens < threshold, 'summary and tail leave room for new work');
    }
  }
});

test('an unknown compatible model does not inherit an unrelated vendor budget from its name', () => {
  const [model] = modelsFromUpstream({data:[{id:'MiniMax-M3'}]});
  assert.equal(model.contextWindow,null);
  assert.deepEqual(model.efforts,[]);
});

test('aggregator discovery extracts max_tokens safely, marks non-chat types, and maps none to DSH off:"none"', () => {
  const models = modelsFromUpstream({
    data: [
      {
        id: 'deepseek/deepseek-v4.1-flash',
        type: 'language',
        context_window: 1048576,
        max_tokens: 32768,
        modalities: { input: ['text', 'image', 'pdf'], output: ['text'] },
        reasoning_options: [{ type: 'toggle' }, { type: 'effort', values: ['none', 'low', 'high', 'max'] }],
      },
      {
        id: 'zai/glm-5.3-flash',
        type: 'language',
        context_window: 1000000,
        max_tokens: 131000,
        modalities: { input: ['text', 'image', 'video'], output: ['text'] },
        reasoning_options: [{ type: 'effort', values: ['low', 'high', 'max'] }],
      },
      {
        id: 'zai/glm-5.3',
        type: 'language',
        context_window: 1000000,
        max_tokens: 1000000,
        modalities: { input: ['text'], output: ['text'] },
        reasoning_options: [{ type: 'effort', values: ['low', 'high', 'max'] }],
      },
      { id: 'only/off', type: 'language', reasoning_options: [{ type: 'effort', values: ['none'] }] },
      { id: 'bfl/flux-2-pro', type: 'image', modalities: { input: ['text'], output: ['image'] } },
      { id: 'alibaba/wan-v3.0', type: 'video', modalities: { input: ['text'], output: ['video'] } },
      { id: 'baseten/bison-1', type: 'evaluation', modalities: { input: ['text'], output: ['text'] } },
      { id: 'project/titan-embed-v2', type: 'embedding', modalities: { input: ['text'], output: ['text'] } },
    ],
  });
  const byId = Object.fromEntries(models.map((m) => [m.id, m]));
  assert.equal(byId['deepseek/deepseek-v4.1-flash'].maxOutputTokens, 32768);
  assert.equal(byId['deepseek/deepseek-v4.1-flash'].image, true);
  assert.deepEqual(byId['deepseek/deepseek-v4.1-flash'].efforts, ['none', 'low', 'high', 'max']);
  assert.deepEqual(dshModelEfforts(byId['deepseek/deepseek-v4.1-flash']), ['off', 'low', 'high', 'max']);
  assert.equal(resolveDshModelEffort(byId['deepseek/deepseek-v4.1-flash'], ''), 'high');
  assert.equal(resolveDshModelEffort(byId['deepseek/deepseek-v4.1-flash'], 'none'), 'off');
  assert.equal(resolveDshModelEffort(byId['deepseek/deepseek-v4.1-flash'], 'off'), 'off');
  assert.equal(byId['zai/glm-5.3-flash'].maxOutputTokens, 131000);
  assert.equal(byId['zai/glm-5.3'].maxOutputTokens, null);
  for (const id of ['bfl/flux-2-pro', 'alibaba/wan-v3.0', 'baseten/bison-1', 'project/titan-embed-v2']) {
    assert.equal(byId[id].nonChat, true, `${id} should be marked nonChat`);
    assert.equal(byId[id].enabled, false, `${id} should default disabled`);
  }

  const built = buildDshProvidersConfig([{
    id: 'vercel',
    name: 'Vercel',
    baseUrl: 'https://ai-gateway.vercel.sh/v1',
    apiFormat: 'openai-completions',
    apiKey: 'vck_test',
    enabled: true,
    models: [byId['deepseek/deepseek-v4.1-flash'], byId['zai/glm-5.3-flash'], byId['zai/glm-5.3'], byId['only/off']],
  }]);
  const declared = Object.fromEntries(built.cwx_vercel.models.map((m) => [m.id, m]));
  assert.deepEqual(declared['deepseek/deepseek-v4.1-flash'].reasoningEfforts, { off: 'none', low: 'low', high: 'high', max: 'max' });
  assert.equal(declared['deepseek/deepseek-v4.1-flash'].maxTokens, 32768);
  assert.equal(declared['zai/glm-5.3-flash'].maxTokens, 131000);
  assert.equal(declared['zai/glm-5.3'].maxTokens, undefined);
  assert.equal(declared['only/off'].reasoningEfforts, false);

  const compaction = buildDshCompactionConfig(built);
  const glmPolicy = compaction.modelPolicies.find((p) => p.model === 'zai/glm-5.3');
  assert.ok(glmPolicy && glmPolicy.thresholdRatio >= 0.4, 'glm-5.3 compaction threshold must stay healthy');
});

test('a live Colab fallback resizes the Harness launch and compaction without persisting over the target', async t => {
  const dir = tmpDir(t), file = path.join(dir, 'providers.json'), key = path.join(dir, 'channel');
  const id = 'colab-muse';
  fs.writeFileSync(key, 'fixture', {mode: 0o600});
  fs.writeFileSync(file, JSON.stringify({providers:[{id:'colab', preset:'colab', models:[{id,contextWindow:1048576}]}]}));
  const store = new CustomProviderStore({file, colabKeyFile:key});
  const parsed = parseExternalModel('custom/colab/' + id);
  for (const ctxSize of [524288, 131072, 1048576]) {
    store.readColabRuntime = async () => ({state:'running', mode:'muse', ready:true, ctxSize});
    const status = await store.refreshColab(parsed.fullModel);
    const {config, model} = store.launch(parsed, status);
    assert.equal(model.contextWindow, ctxSize);
    assert.equal(config.cwx_colab.models[0].contextWindow, ctxSize);
    assert.equal(store.listPublic()[0].models[0].contextWindow, ctxSize);
    assert.equal(store.get('colab').models[0].contextWindow, 1048576);
    const policy = buildDshCompactionConfig(config).modelPolicies[0];
    assert.ok(policy.thresholdRatio * ctxSize + policy.headroomTokens + config.cwx_colab.models[0].maxTokens <= ctxSize);
  }
  store.readColabRuntime = async () => ({state:'running', mode:'daily', ctxSize:65536});
  await assert.rejects(store.refreshColab(parsed.fullModel), {code:'COLAB_CONTEXT_UNAVAILABLE'});
  assert.equal(store.liveColabWindow(parsed.fullModel), null);
});
