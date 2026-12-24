import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CustomProviderStore } from '../src/custom-providers.mjs';
import {
  getMemoryBridgeRoutingSnapshot,
  saveMemoryBridgeRouting,
  syncMemoryBridgePrimaryKey,
  testMemoryBridgeRoute,
  updateEnvText,
} from '../src/memorybridge-routing.mjs';

function makeFixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cweb-mb-routing-'));
  const providersFile = path.join(dir, 'custom-providers.json');
  fs.writeFileSync(providersFile, JSON.stringify({
    version: 2,
    providers: [
      {
        id: 'custom',
        name: 'Vercel',
        preset: '',
        enabled: true,
        baseUrl: 'https://ai-gateway.vercel.sh/v1',
        apiFormat: 'openai-completions',
        apiKey: 'test-vendor',
        models: [
          { id: 'deepseek/deepseek-v4.1-flash', enabled: true },
          { id: 'zai/glm-5.3-flash', enabled: true },
          { id: 'disabled/model', enabled: false },
        ],
      },
      {
        id: 'deepseek',
        name: 'DeepSeek',
        preset: 'deepseek',
        enabled: true,
        baseUrl: 'https://api.deepseek.com',
        apiFormat: 'deepseek-official',
        apiKey: 'test-model',
        models: [
          { id: 'deepseek-flash', enabled: true },
        ],
      },
    ],
  }), { mode: 0o600 });

  const summaryEnvFile = path.join(dir, 'memorybridge-daily-summary.env');
  fs.writeFileSync(summaryEnvFile, [
    '# Keep comment',
    'MEMORYBRIDGE_SUMMARY_BASE_URL=http://127.0.0.1:11434/v1',
    'MEMORYBRIDGE_SUMMARY_MODEL=qwen3:4b-instruct',
    'MEMORYBRIDGE_SUMMARY_LOOKBACK_DAYS=7',
    'MEMORYBRIDGE_SUMMARY_PRIMARY_PROVIDER=vercel',
    'MEMORYBRIDGE_SUMMARY_PRIMARY_MODEL=deepseek/deepseek-v4.1-flash',
    'MEMORYBRIDGE_SUMMARY_PRIMARY_BASE_URL=https://ai-gateway.vercel.sh/v1',
    `MEMORYBRIDGE_SUMMARY_PRIMARY_API_KEY_FILE=${path.join(dir, 'primary.key')}`,
    '',
  ].join('\n'), { mode: 0o640 });

  const coreEnvFile = path.join(dir, 'memorybridge.env');
  fs.writeFileSync(coreEnvFile, 'MEMORYBRIDGE_EMBED_MODEL=qwen3-embedding:0.6b\n', { mode: 0o640 });

  const primaryKeyFile = path.join(dir, 'primary.key');
  fs.writeFileSync(primaryKeyFile, 'test-vendor\n', { mode: 0o600 });

  const lastRunFile = path.join(dir, 'last-run.json');
  fs.writeFileSync(lastRunFile, JSON.stringify({
    schema: 1,
    finished_at: '2026-12-20T18:40:47Z',
    ok: true,
    queued: 14,
    consolidation_accepted: 1,
    added: 14,
    errors: 0,
    consolidation_errors: 0,
  }), { mode: 0o600 });

  const store = new CustomProviderStore({ file: providersFile });
  return { dir, providersFile, summaryEnvFile, coreEnvFile, primaryKeyFile, lastRunFile, store };
}

test('snapshot loads routing, options, last-run status, and live Qdrant total without leaking keys', async () => {
  const fx = makeFixture();
  try {
    const fakeFetch = async (url) => {
      const s = String(url);
      if (s.endsWith('/api/tags')) {
        return { ok: true, json: async () => ({ models: [{ name: 'qwen3:4b-instruct' }, { name: 'qwen3-embedding:0.6b' }] }) };
      }
      if (s.endsWith('/collections/memorybridge_raw')) {
        return { ok: true, json: async () => ({ result: { points_count: 2968 } }) };
      }
      if (s.endsWith('/collections/memorybridge_fallback')) {
        return { ok: true, json: async () => ({ result: { points_count: 27858 } }) };
      }
      return { ok: false, status: 404, json: async () => ({}) };
    };

    const snap = await getMemoryBridgeRoutingSnapshot({
      customProviders: fx.store,
      summaryEnvFile: fx.summaryEnvFile,
      coreEnvFile: fx.coreEnvFile,
      lastRunFile: fx.lastRunFile,
      fetchImpl: fakeFetch,
    });

    assert.equal(snap.ok, true);
    assert.equal(snap.configured, true);
    assert.equal(snap.routing.dailyPrimary, 'custom/custom/deepseek/deepseek-v4.1-flash');
    assert.equal(snap.routing.fallbackModel, 'qwen3:4b-instruct');
    assert.equal(snap.routing.embeddingModel, 'qwen3-embedding:0.6b');
    assert.equal(snap.status.lastRun.ok, true);
    assert.equal(snap.status.lastRun.added, 14);
    assert.equal(snap.status.totalPoints, 30826);
    assert.ok(snap.options.fallbackModel.every((o) => !o.value.includes('embed')));
    const serialized = JSON.stringify(snap);
    assert.ok(!serialized.includes('test-vendor'));
    assert.ok(!serialized.includes('test-model'));
  } finally {
    fs.rmSync(fx.dir, { recursive: true, force: true });
  }
});

test('save updates env and 0600 key file without disturbing unrelated env vars', () => {
  const fx = makeFixture();
  try {
    // 1) Switch to DeepSeek official
    saveMemoryBridgeRouting({
      dailyPrimary: 'dsh/deepseek-flash',
      fallbackModel: 'qwen3:4b-instruct',
      customProviders: fx.store,
      summaryEnvFile: fx.summaryEnvFile,
      primaryKeyFile: fx.primaryKeyFile,
    });
    const env1 = fs.readFileSync(fx.summaryEnvFile, 'utf8');
    assert.match(env1, /^# Keep comment/m);
    assert.match(env1, /MEMORYBRIDGE_SUMMARY_LOOKBACK_DAYS=7/);
    assert.match(env1, /MEMORYBRIDGE_SUMMARY_PRIMARY_PROVIDER=openai/);
    assert.match(env1, /MEMORYBRIDGE_SUMMARY_PRIMARY_MODEL=deepseek-flash/);
    assert.match(env1, /MEMORYBRIDGE_SUMMARY_PRIMARY_CUSTOM_PROVIDER_ID=deepseek/);
    assert.equal(fs.readFileSync(fx.primaryKeyFile, 'utf8').trim(), 'test-model');
    assert.equal(fs.statSync(fx.primaryKeyFile).mode & 0o777, 0o600);


    // 2) Switch back to Vercel and test automatic key sync after key rotation
    saveMemoryBridgeRouting({
      dailyPrimary: 'custom/custom/deepseek/deepseek-v4.1-flash',
      fallbackModel: 'qwen3:4b-instruct',
      customProviders: fx.store,
      summaryEnvFile: fx.summaryEnvFile,
      primaryKeyFile: fx.primaryKeyFile,
    });
    assert.equal(fs.readFileSync(fx.primaryKeyFile, 'utf8').trim(), 'test-vendor');

    const raw = JSON.parse(fs.readFileSync(fx.providersFile, 'utf8'));
    raw.providers[0].apiKey = 'vck-secret-rotated-9999';
    fs.writeFileSync(fx.providersFile, JSON.stringify(raw), { mode: 0o600 });
    const synced = syncMemoryBridgePrimaryKey({
      customProviders: fx.store,
      summaryEnvFile: fx.summaryEnvFile,
      primaryKeyFile: fx.primaryKeyFile,
    });
    assert.equal(synced.synced, true);
    assert.equal(synced.changed, true);
    assert.equal(fs.readFileSync(fx.primaryKeyFile, 'utf8').trim(), 'vck-secret-rotated-9999');

    // 3) Switch to agy and local cleanly removes HTTP keys
    saveMemoryBridgeRouting({
      dailyPrimary: 'agy/claude-sonnet-5-5-low',
      fallbackModel: 'qwen3:4b-instruct',
      customProviders: fx.store,
      summaryEnvFile: fx.summaryEnvFile,
      primaryKeyFile: fx.primaryKeyFile,
    });
    const envAgy = fs.readFileSync(fx.summaryEnvFile, 'utf8');
    assert.match(envAgy, /MEMORYBRIDGE_SUMMARY_PRIMARY_PROVIDER=agy/);
    assert.ok(!envAgy.includes('MEMORYBRIDGE_SUMMARY_PRIMARY_BASE_URL='));

    saveMemoryBridgeRouting({
      dailyPrimary: 'local',
      fallbackModel: 'qwen3:4b-instruct',
      customProviders: fx.store,
      summaryEnvFile: fx.summaryEnvFile,
      primaryKeyFile: fx.primaryKeyFile,
    });
    const envLocal = fs.readFileSync(fx.summaryEnvFile, 'utf8');
    assert.match(envLocal, /MEMORYBRIDGE_SUMMARY_PRIMARY_PROVIDER=$/m);
    assert.ok(!envLocal.includes('MEMORYBRIDGE_SUMMARY_PRIMARY_MODEL='));
  } finally {
    fs.rmSync(fx.dir, { recursive: true, force: true });
  }
});

test('connectivity test sends reasoning_effort=none and retries on HTTP 400 compatibility rejection', async () => {
  const fx = makeFixture();
  try {
    const calls = [];
    const fakeFetch = async (url, init) => {
      const body = JSON.parse(init.body);
      calls.push({ url: String(url), auth: init.headers.Authorization, body });
      if (calls.length === 1) {
        return { ok: false, status: 400, json: async () => ({ error: { message: 'unsupported reasoning_effort' } }) };
      }
      return { ok: true, status: 200, json: async () => ({ choices: [{ message: { content: 'OK' } }] }) };
    };

    const res = await testMemoryBridgeRoute({
      dailyPrimary: 'custom/custom/deepseek/deepseek-v4.1-flash',
      fallbackModel: 'qwen3:4b-instruct',
      customProviders: fx.store,
      fetchImpl: fakeFetch,
    });
    assert.equal(res.ok, true);
    assert.equal(res.checks.length, 1);
    assert.equal(calls.length, 2);
    assert.equal(calls[0].body.reasoning_effort, 'none');
    assert.equal('reasoning_effort' in calls[1].body, false);
    assert.ok(!JSON.stringify(res).includes('test-vendor'));
  } finally {
    fs.rmSync(fx.dir, { recursive: true, force: true });
  }
});

test('updateEnvText preserves formatting and replaces/removes keys cleanly', () => {
  const out = updateEnvText('# header\nA=1\nB=2\n', { B: '22', C: '3' }, ['A']);
  assert.equal(out, '# header\nB=22\nC=3\n');
});
