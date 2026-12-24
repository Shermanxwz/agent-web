import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { companions, companionKeyForModel } from '../public/companion-identity.js';

const source = fs.readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
test('the companion model picker uses the Muse and Meta brand in both languages', () => {
  const group = source.slice(source.indexOf('function modelGroupMeta('), source.indexOf('\nfunction modelLabel('));
  for (const lang of ['zh', 'en']) {
    const meta = vm.runInNewContext(group + '\nmodelGroupMeta(model)', {
      companions, companionKeyForModel, state: { lang }, modelId: m => m.id, model: { id: 'muse/meta-muse', displayName: 'J.A.R.V.I.S (Muse)' },
    });
    assert.equal(meta.badge, 'Muse');
    assert.equal(meta.cleanTitle, 'Muse (Meta)');
  }
});

const persistSource = source.slice(source.indexOf('async function persistModelSettings(){'), source.indexOf('\nfunction startConfigSync()'));
const externalSource = source.slice(source.indexOf('function isCustomModelValue('), source.indexOf('\nfunction hasOfficialContextWindow('));

async function persist(model, { collection = '', activeThread = false, batch = true } = {}) {
  const writes = [], saves = [];
  const context = {
    state: { homeView: !activeThread, currentThread: activeThread ? { id: 'thread-1' } : null, threads: [], serverModelSettings: null },
    $: id => ({ value: id === 'modelSelect' ? model : 'high' }),
    currentModelScopeKey: () => collection || 'local',
    localStorage: { removeItem() {} },
    setConfigSyncStatus() {},
    api: async (url, request) => { saves.push({ url, body: JSON.parse(request.body) }); return {}; },
    collectionScopeFromLocation: () => ({ collection }),
    hasRequest: method => method !== 'config/batchWrite' || batch,
    hasRequestField: () => true,
    canWebWrite: () => true,
    localWebTurnActive: () => false,
    autonomousParams: (_method, params) => params,
    rpc: async (method, params) => { writes.push({ method, params }); return {}; },
    loadCodexConfig: async () => {},
    console,
  };
  await vm.runInNewContext(`${externalSource}\n${persistSource}\npersistModelSettings()`, context);
  return { writes: JSON.parse(JSON.stringify(writes)), saves };
}

for (const model of ['agy/gemini-4-carbon', 'dsh/deepseek-v4-pro', 'custom/example/model']) {
  for (const activeThread of [false, true]) {
    test(`${model} settings never overwrite the official Codex default (${activeThread ? 'thread' : 'home'})`, async () => {
      const result = await persist(model, { activeThread });
      assert.equal(result.saves[0].body.model, model);
      assert.equal(result.writes.some(call => call.method.startsWith('config/')), false);
      assert.equal(result.writes.filter(call => call.method === 'thread/settings/update').length, activeThread ? 1 : 0);
    });
  }
}

test('native Codex models keep the official batch configuration write', async () => {
  const { writes } = await persist('gpt-6-sol');
  assert.deepEqual(writes, [{ method: 'config/batchWrite', params: {
    edits: [{ keyPath: 'model', mergeStrategy: 'replace', value: 'gpt-6-sol' }, { keyPath: 'model_reasoning_effort', mergeStrategy: 'replace', value: 'high' }], reloadUserConfig: true,
  } }]);
});

test('native Codex models retain the official single-value fallback', async () => {
  const { writes } = await persist('gpt-6-sol', { batch: false });
  assert.equal(writes.length, 2);
  assert.ok(writes.every(call => call.method === 'config/value/write'));
});

test('collection selections never change host defaults', async () => {
  const { writes } = await persist('gpt-6-sol', { collection: 'collection-1' });
  assert.deepEqual(writes, []);
});
