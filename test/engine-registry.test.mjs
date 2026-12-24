import test from 'node:test';
import assert from 'node:assert/strict';
import {
  EngineRegistry,
  createPlatformEngineRegistry,
  validateEngineAdapter,
  isExternalModel,
  parseExternalModel,
  engineIdForModel,
  buildModelEntry,
} from '../src/engines/index.mjs';

test('EngineRegistry validates adapter contracts and supports dynamic 1-file engine plugins', async () => {
  const registry = new EngineRegistry();
  assert.throws(() => registry.register({}), /Invalid engine adapter id/);
  assert.throws(() => validateEngineAdapter({ id: 'Bad Id!', label: 'Bad', kind: 'external-cli' }), /Invalid engine adapter id/);

  // Dynamically register a hypothetical future engine (e.g. claude) without touching any core file.
  let authActionCount = 0;
  const mockClaude = {
    id: 'claude',
    label: 'Anthropic Claude Code',
    kind: 'external-cli',
    capabilities: { planMode: true, compaction: true, attachments: true },
    supportsModel: (model) => String(model || '').startsWith('claude/'),
    parseModel: (model) => ({ engine: 'claude', platform: 'claude', rawModel: String(model || '').slice('claude/'.length), fullModel: String(model || '') }),
    listModels: () => [
      buildModelEntry({
        id: 'claude/claude-opus-4-6',
        displayName: 'Claude Opus 4.6 (Claude Code)',
        description: 'Mock dynamic engine plugin',
        defaultReasoningEffort: 'high',
      }),
    ],
    getHealth: () => ({ enabled: true, available: true, authenticated: true, status: 'ready' }),
    getRuntimeDetailSpec: () => ({ id: 'claude', binary: '/usr/local/bin/claude' }),
    handlesAuthAction: (action) => action === 'claude-status',
    handleAuthAction: async () => {
      authActionCount += 1;
      return { ok: true, engine: 'claude' };
    },
  };

  registry.register(mockClaude);
  assert.deepEqual(registry.ids(), ['claude']);
  assert.equal(registry.resolveForModel('claude/claude-opus-4-6')?.id, 'claude');
  assert.equal(registry.isExternalModel('claude/claude-opus-4-6'), true);
  assert.equal(registry.isNativeCodexModel('claude/claude-opus-4-6'), false);
  assert.deepEqual(registry.parseModel('claude/claude-opus-4-6'), {
    engine: 'claude',
    platform: 'claude',
    rawModel: 'claude-opus-4-6',
    fullModel: 'claude/claude-opus-4-6',
  });
  assert.equal((await registry.listModels()).length, 1);
  assert.equal(registry.runtimeDetailSpecs().length, 1);

  const authRes = await registry.dispatchAuthAction('claude-status', {});
  assert.deepEqual(authRes, { handled: true, engineId: 'claude', result: { ok: true, engine: 'claude' } });
  assert.equal(authActionCount, 1);
  assert.deepEqual(await registry.dispatchAuthAction('unknown-action', {}), { handled: false });

  // Registering with same id cleanly replaces the adapter
  registry.register({ ...mockClaude, label: 'Claude Code v2' });
  assert.equal(registry.get('claude')?.label, 'Claude Code v2');
  assert.equal(registry.unregister('claude'), true);
  assert.equal(registry.get('claude'), null);
});

test('createPlatformEngineRegistry exposes the installed engines and accurate platform health modes', () => {
  const fakeBridge = {
    isEnabled: () => true,
    env: {},
    resolveBinaries: () => ({ agyBin: '/usr/local/bin/agy', dshBin: '/usr/local/bin/dsh' }),
    isAgyAuthenticated: () => true,
    isDshAuthenticated: () => true,
    getAuthStatus: () => ({
      agy: { installed: true, authenticated: true, email: 'user@example.com' },
      dsh: { installed: true, authenticated: true, hasApiKey: true },
    }),
    listModels: () => [
      buildModelEntry({ id: 'agy/gemini-4-argon', displayName: 'Gemini 4 Argon (Antigravity)', description: 'AGY' }),
      buildModelEntry({ id: 'dsh/deepseek-v4', displayName: 'DeepSeek V4 (DeepSeek)', description: 'DSH' }),
    ],
    listCustomProviders: () => [{ id: 'p1', name: 'Provider 1', models: [{ id: 'm1' }] }],
    customProviders: { listPublic: () => [{ id: 'p1', name: 'Provider 1', enabled: true, hasApiKey: true, models: [{ id: 'm1' }] }] },
    agyBin: '/usr/local/bin/agy',
    dshBin: '/usr/local/bin/dsh',
  };

  // 1. Normal multi-engine mode (Codex enabled + ready)
  const normal = createPlatformEngineRegistry({
    codex: {
      getCodexClient: () => ({ isReady: () => true }),
      isEnabled: () => true,
      isAvailable: () => true,
      getVersion: () => '0.120.0',
    },
    externalBridge: fakeBridge,
  });
  assert.deepEqual(normal.ids(), ['codex', 'agy', 'dsh', 'custom', 'dots', 'muse', 'gemini']);
  const normalHealth = normal.platformHealth();
  assert.equal(normalHealth.mode, 'multi-engine');
  assert.equal(normalHealth.codexEnabled, true);
  assert.equal(normalHealth.codexAvailable, true);
  assert.equal(normalHealth.engines.codex.status, 'ready');
  assert.equal(normalHealth.engines.agy.status, 'ready');
  assert.equal(normalHealth.engines.dsh.status, 'ready');
  assert.equal(normalHealth.engines.custom.status, 'ready');
  assert.equal(normalHealth.engines.orchestrator, undefined);

  // 2. Neutral-only mode (Codex disabled via CWEB_DISABLE_CODEX=1)
  const neutralOnly = createPlatformEngineRegistry({
    codex: {
      getCodexClient: () => ({ isReady: () => false }),
      isEnabled: () => false,
      isAvailable: () => false,
    },
    externalBridge: fakeBridge,
  });
  const neutralHealth = neutralOnly.platformHealth();
  assert.equal(neutralHealth.mode, 'neutral-only');
  assert.equal(neutralHealth.codexEnabled, false);
  assert.equal(neutralHealth.codexAvailable, false);
  assert.equal(neutralHealth.engines.codex.status, 'disabled');
  assert.ok(neutralHealth.readyEngines.includes('agy'));
  assert.ok(neutralHealth.readyEngines.includes('dsh'));
  assert.equal(neutralHealth.readyEngines.includes('codex'), false);

  fakeBridge.isDshAuthenticated = () => false;
  // 3. Fallback model selection prefers authenticated external models over unauthenticated ones
  const picked = neutralOnly.pickFallbackModel({
    models: [
      { model: 'dsh/deepseek-flash', displayName: 'DeepSeek Flash (Harness · 未登录)' },
      { model: 'agy/gemini-4-argon', displayName: 'Gemini 4 Argon (Antigravity)' },
    ],
    preferred: 'gpt-5.4',
  });
  assert.equal(picked, 'agy/gemini-4-argon');

  const pickedPreferred = neutralOnly.pickFallbackModel({
    models: [
      { model: 'dsh/deepseek-flash', displayName: 'DeepSeek Flash (Harness · 未登录)' },
      { model: 'agy/gemini-4-argon', displayName: 'Gemini 4 Argon (Antigravity)' },
    ],
    preferred: 'dsh/deepseek-flash',
  });
  assert.equal(pickedPreferred, 'dsh/deepseek-flash');
});

test('catalog model routing helpers remain backward compatible across all model namespaces', () => {
  assert.equal(isExternalModel('agy/gemini-4-argon'), true);
  assert.equal(isExternalModel('agy/gemini-pro-orchestrator-neon'), true);
  assert.equal(isExternalModel('dsh/deepseek-v4'), true);
  assert.equal(isExternalModel('custom/provider-a/model-1'), true);
  assert.equal(isExternalModel('cweb/orchestrator'), false);
  assert.equal(isExternalModel('gpt-5.4'), false);

  assert.equal(engineIdForModel('agy/gemini-4-argon'), 'agy');
  assert.equal(engineIdForModel('agy/gemini-pro-orchestrator-neon'), 'agy');
  assert.equal(engineIdForModel('dsh/deepseek-v4'), 'dsh');
  assert.equal(engineIdForModel('custom/p1/m1'), 'custom');
  assert.equal(engineIdForModel('gpt-5.4'), 'codex');

  const parsedCustom = parseExternalModel('custom/p1/sub/model');
  assert.equal(parsedCustom.platform, 'custom');
  assert.equal(parsedCustom.providerId, 'p1');
  assert.equal(parsedCustom.rawModel, 'sub/model');
  assert.equal(parsedCustom.fullModel, 'custom/p1/sub/model');
  assert.equal(parseExternalModel('gpt-5.4'), null);
});
