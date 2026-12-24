import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { chmod, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { CustomProviderStore, dshColabPolicy } from '../src/custom-providers.mjs';
import { parseExternalModel } from '../src/engines/catalog.mjs';
import { DEEPSEEK, COLAB, harnessCatalog } from '../src/engines/harness-catalog.mjs';
import { createDeepSeekMonitor } from '../src/deepseek-monitor.mjs';
import { fetchUpstreamModels } from '../src/provider-discovery.mjs';

const DSH = ['/usr/bin/dsh', '/usr/local/bin/dsh'].find(existsSync);
const response = body => Response.json(body);
const key = 'test-secret-not-for-export';
async function fixture(t, fetchImpl, presets = []) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'cweb-direct-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = new CustomProviderStore({
    file: path.join(dir, 'providers.json'), colabKeyFile: path.join(dir, 'bridge-key'), fetchImpl,
  });
  for (const entry of presets) store.catalog.set(entry.id, { name: entry.id, catalog: new Map(), ...entry });
  return store;
}
const google = { id: 'google', baseUrl: 'https://google.invalid/v1beta', apiFormat: 'google-generative-ai' };
const anthropic = { id: 'anthropic', baseUrl: 'https://claude.invalid', apiFormat: 'anthropic-messages' };

test('one official key powers the model picker, native route, balance and summary routing', async t => {
  const record = {
    id: 'deepseek-flash', effort: { supported_levels: ['low', 'high', 'max'], default_level: 'high' },
    input_modalities: ['text', 'image'], context_window: 1048576, max_output_tokens: 393216,
    api_capabilities: { files: true }, client_metadata: { beta: ['future'] },
  };
  const store = await fixture(t, async (url, options) => {
    assert.equal(url, 'https://api.deepseek.com/models');
    assert.equal(options.headers['x-api-key'], key);
    assert.equal(options.redirect, 'error');
    return response({ data: [record] });
  });
  await store.save({ preset: 'deepseek', baseUrl: 'https://other.invalid', apiKey: key }, { discover: true });
  const [saved] = store.listPublic();
  assert.equal(saved.id, 'deepseek');
  assert.equal(saved.baseUrl, DEEPSEEK.baseUrl);
  assert(!JSON.stringify(saved).includes(key));
  assert.equal(saved.models[0].image, true);
  assert.equal(saved.models[0].maxOutputTokens, 393216);
  assert.equal(saved.models[0].defaultEffort, 'high');
  assert.deepEqual(saved.models[0].efforts, ['low', 'high', 'max']);
  assert.equal(saved.models[0].upstream, undefined);
  assert.deepEqual(store.modelMetadata('deepseek', record.id).upstream, record);
  assert.equal((await stat(store.file)).mode & 0o777, 0o600);
  const launch = store.launch(parseExternalModel('dsh/deepseek-flash'));
  assert.equal(launch.provider, 'deepseek-official');
  assert.deepEqual(launch.config, {});
  assert.deepEqual(launch.env, { DEEPSEEK_API_KEY: key });
  assert.equal(store.officialKey(), key);
  assert.equal(store.chatCompletionTarget('dsh/deepseek-flash').provider.apiKey, key);
  assert.equal(store.chatCompletionTarget('custom/deepseek/deepseek-flash'), null);
  assert.equal(store.chatCompletionTarget('dsh/nonexistent'), null);
  await store.updateModels('deepseek', [{ id: record.id, enabled: false, efforts: ['medium'] }]);
  assert.throws(() => store.launch(parseExternalModel('dsh/deepseek-flash')), { code: 'CUSTOM_MODEL_NOT_FOUND' });
  assert.equal(store.chatCompletionTarget(record.id), null);
  await store.discover('deepseek');
  assert.deepEqual(store.get('deepseek').models[0].efforts, ['low', 'high', 'max']);
  assert.equal(store.get('deepseek').models[0].enabled, false);
  await store.remove('deepseek');
  assert.equal(store.officialKey(), '');
  assert.throws(() => store.launch(parseExternalModel('dsh/deepseek-flash')));
});

test('Gemini reads every page and preserves native limits and unknown fields without publishing credentials', async t => {
  const urls = [];
  const store = await fixture(t, async (url, options) => {
    urls.push(url);
    assert.equal(options.headers['x-goog-api-key'], key);
    assert.equal(options.headers.authorization, undefined);
    if (urls.length === 1) return response({
      models: [{ name: 'models/flash', inputTokenLimit: 64000, outputTokenLimit: 8000, displayName: 'Flash',
        thinking: true, supportedGenerationMethods: ['generateContent'], vendor: { future: 12, token_echo: key },
        'x-goog-api-key': 'sample-secret' }],
      nextPageToken: 'next +/?',
    });
    return response({ models: [{ name: 'models/embed', supportedGenerationMethods: ['embedContent'] }] });
  }, [google]);
  await store.save({ preset: 'google', apiKey: key }, { discover: true });
  assert.deepEqual(urls, [google.baseUrl + '/models?pageSize=1000', google.baseUrl + '/models?pageSize=1000&pageToken=next+%2B%2F%3F']);
  const [m, embed] = store.listPublic()[0].models;
  assert.deepEqual([m.id, m.contextWindow, m.maxOutputTokens, m.protocol], ['flash', 64000, 8000, google.apiFormat]);
  assert(!embed.enabled && embed.nonChat);
  const detail = store.modelMetadata('google', m.id);
  assert.equal(detail.upstream.thinking, true);
  assert.equal(detail.upstream.vendor.future, 12);
  assert(!JSON.stringify(detail).includes(key));
  assert(!JSON.stringify(detail).includes('sample-secret'));
  const route = store.launch(parseExternalModel('custom/google/flash'));
  assert.equal(route.provider, 'google');
  assert.equal(route.config.google.api, undefined);
  assert.equal(route.config.google.baseURL, undefined);
});

test('Anthropic pagination and capability metadata survive a failed rotation and cursor loop', async t => {
  const urls = [];
  const row = { id: 'claude', max_input_tokens: 250000, max_output_tokens: 32000, capabilities: {
    thinking: { supported: true }, vision: { supported: true }, pdf: { supported: true }, foo: { bar: 34 },
  } };
  const store = await fixture(t, async (url, options) => {
    urls.push(url);
    assert.equal(options.headers['anthropic-version'], '2023-06-01');
    if (options.headers['x-api-key'] !== key) return new Response('denied ' + options.headers['x-api-key'], { status: 401 });
    if (urls.length === 1) return response({ data: [row], has_more: true, last_id: 'claude' });
    return response({ data: [{ id: 'new' }], has_more: false });
  }, [anthropic]);
  await store.save({ preset: 'anthropic', apiKey: key }, { discover: true });
  assert.deepEqual(urls, [anthropic.baseUrl + '/v1/models', anthropic.baseUrl + '/v1/models?after_id=claude']);
  const original = await readFile(store.file, 'utf8');
  assert.equal(store.get('anthropic').models[0].image, true);
  assert.deepEqual(store.modelMetadata('anthropic', row.id).upstream, row);
  await assert.rejects(store.save({ id: 'anthropic', apiKey: 'invalid-rotation' }, { discover: true }),
    e => e.upstreamStatus === 401 && !e.message.includes('invalid-rotation'));
  store.fetchImpl = async () => response({ data: [row], has_more: true, last_id: 'same' });
  await assert.rejects(store.discover('anthropic'), /游标/);
  store.fetchImpl = async () => response({ data: [] });
  await assert.rejects(store.discover('anthropic'), /空目录/);
  assert.equal(await readFile(store.file, 'utf8'), original);
  await assert.rejects(store.save({ id: 'anthropic', apiKey: 'race' }, { create: true }), { status: 409 });
});

test('mixed catalog keeps original protocol origins, new ids get an explicit wire API and accounts stay separate', async t => {
  const catalog = new Map([
    ['a/1', { id: 'a/1', api: 'anthropic-messages', baseUrl: 'https://mixed.invalid/api', contextWindow: 46000,
      maxTokens: 4000, input: ['text', 'image'], efforts: ['high'], compat: { future: true } }],
    ['b/2', { id: 'b/2', api: 'openai-completions', baseUrl: 'https://mixed.invalid/api/v1' }],
  ]);
  const preset = { id: 'openrouter', apiFormat: 'openai-completions', baseUrl: 'https://mixed.invalid/api/v1', mixed: true, catalog };
  const store = await fixture(t, async () => response({ data: [{ id: 'a/1' }, { id: 'b/2' },
    { id: 'future/3', architecture: { input_modalities: ['text', 'image'] }, context_length: 200000,
      top_provider: { max_completion_tokens: 12345 }, pricing: { prompt: '0.0003' } }] }), [preset]);
  await Promise.all(['work', 'private'].map(id => store.save({ id, preset: preset.id, apiKey: 'secret-' + id }, { discover: true })));
  assert.equal(store.listPublic().length, 2);
  const a = store.launch(parseExternalModel('custom/work/a/1'));
  assert.equal(a.provider, 'openrouter');
  assert.equal(a.api, 'anthropic-messages');
  assert.equal(a.baseUrl, 'https://mixed.invalid/api');
  assert.equal(a.config.openrouter.api, undefined);
  assert.equal(a.config.openrouter.models[0].reasoningEfforts, undefined);
  assert.deepEqual(a.env, { CWEB_CUSTOM_API_KEY_WORK: 'secret-work' });
  const b = store.launch(parseExternalModel('custom/private/future/3'));
  assert.equal(b.config.cwx_private.api, 'openai-completions');
  assert.equal(b.config.cwx_private.models[0].maxTokens, 12345);
  assert.equal(b.config.cwx_private.models[0].contextWindow, 200000);
  assert.deepEqual(b.env, { CWEB_CUSTOM_API_KEY_PRIVATE: 'secret-private' });
  assert.equal(store.chatCompletionTarget('a/1'), null);
  assert.equal(store.chatCompletionTarget('b/2'), null);
  assert.equal(store.chatCompletionTarget('custom/work/b/2').provider.apiKey, 'secret-work');
  assert.deepEqual(store.modelMetadata('work', 'a/1').catalog.compat, { future: true });
  store.fetchImpl = async () => new Response('', { status: 404 });
  await assert.rejects(store.discover('private'), { upstreamStatus: 404 });
  await assert.rejects(store.save({ id: 'private', apiKey: 'other' }, { discover: true }), { upstreamStatus: 404 });
  assert.equal(store.get('private').apiKey, 'secret-private');
  assert.equal(store.get('private').source, 'upstream');
  assert.equal(store.modelMetadata('private', 'future/3').upstream.context_length, 200000);
  await store.save({ id: 'offline', preset: preset.id, apiKey: 'api-key' }, { discover: true });
  assert.equal(store.get('offline').source, 'catalog');
  assert.equal(store.modelMetadata('offline', 'a/1').upstream, null);
});

test('managed Colab uses only its owner-readable credential, rotates in place and cannot be edited or removed', async t => {
  const id = 'colab-flash';
  const store = await fixture(t, async (url, options) => {
    assert.equal(url, COLAB.baseUrl + '/models');
    assert.equal(options.headers.authorization, 'Bearer ' + key);
    return response({ data: [{ id, context_window: 262144, max_output_tokens: 65536 }] });
  });
  await assert.rejects(store.provisionColab(), { status: 503 });
  await writeFile(store.colabKeyFile, key, { mode: 0o600 });
  await store.provisionColab();
  await writeFile(store.colabKeyFile, 'rotated');
  const saved = await readFile(store.file, 'utf8');
  await store.provisionColab();
  assert.equal(await readFile(store.file, 'utf8'), saved);
  assert(!(await readFile(store.file, 'utf8')).includes(key));
  assert(!JSON.stringify(store.listPublic()).includes('rotated'));
  const route = store.launch(parseExternalModel('custom/colab/' + id));
  assert.equal(route.config.cwx_colab.models[0].maxTokens, 32768);
  assert.equal(route.config.cwx_colab.timeoutMs, 1800000);
  assert.deepEqual(route.env, { CWEB_CUSTOM_API_KEY_COLAB: 'rotated' });
  assert.equal(dshColabPolicy('custom/other/' + id), null);
  await assert.rejects(store.save({ id: 'colab', apiKey: 'wrong' }), { code: 'CUSTOM_PROVIDER_MANAGED' });
  await assert.rejects(store.remove('colab'), { code: 'CUSTOM_PROVIDER_MANAGED' });
  await chmod(store.colabKeyFile, 0o644);
  assert.throws(() => store.launch(parseExternalModel('custom/colab/' + id)), { status: 503 });
});

test('a late balance reply never displays or overwrites the current account after a key rotation', async t => {
  const store = await fixture(t);
  let release;
  const wait = new Promise(resolve => { release = resolve; });
  let current = 'old';
  const monitor = createDeepSeekMonitor({ apiKey: () => current, stateDir: path.dirname(store.file), fetchImpl: async (url, opts) => {
    const original = opts.headers.Authorization === 'Bearer old';
    if (original) await wait;
    return response({ is_available: true, balance_infos: [{ currency: 'CNY', total_balance: original ? '1' : '9',
      granted_balance: '0', topped_up_balance: '0' }] });
  } });
  const pending = monitor.refresh();
  current = 'new';
  await monitor.refresh();
  release();
  assert.equal((await pending).balance_infos[0].total_balance, '9');
  assert.equal(JSON.parse(await readFile(path.join(path.dirname(store.file), 'deepseek-balance.json'))).balance_infos[0].total_balance, '9');
  current = '';
  assert.equal(monitor.read(), null);
});

test('custom endpoints reject silent key reuse after changing origins and discovery errors keep valid state', async t => {
  const store = await fixture(t);
  await store.save({ id: 'host', baseUrl: 'https://fixture.invalid/v1', apiKey: key });
  await assert.rejects(store.save({ id: 'host', baseUrl: 'https://other.invalid/v1' }), /重新填写/);
  await assert.rejects(fetchUpstreamModels(store.get('host'), { fetchImpl: async () => response({ body: 'malformed' }) }), /模型列表/);
  await writeFile(store.file, '{bad json');
  await assert.rejects(store.save({ id: 'replacement', baseUrl: 'https://fixture.invalid', apiKey: 'next' }), { code: 'CUSTOM_PROVIDER_STORE_INVALID' });
  assert.equal(await readFile(store.file, 'utf8'), '{bad json');
});

test('installed Harness provides a direct catalog, excluding routes that need cloud or interactive login', { skip: !DSH }, () => {
  const catalog = harnessCatalog(DSH);
  for (const id of ['google', 'anthropic', 'openai', 'openrouter']) assert(catalog.get(id)?.catalog.size);
  assert.equal(catalog.get('google').apiFormat, 'google-generative-ai');
  assert.equal(catalog.get('openrouter').mixed, true);
  for (const id of ['google-vertex', 'openai-codex', 'github-copilot']) assert(!catalog.has(id));
});
