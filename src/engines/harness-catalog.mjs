// Read the catalog shipped with the selected Harness binary. Only the installed
// package and server-side allowlist control code loading and credential origins.
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

export const DEEPSEEK = Object.freeze({
  id: 'deepseek', name: 'DeepSeek', baseUrl: 'https://api.deepseek.com',
  apiFormat: 'deepseek-official', catalog: new Map(),
});

export const COLAB = Object.freeze({
  id: 'colab', name: 'Colab', baseUrl: 'http://127.0.0.1:18771/v1',
  apiFormat: 'openai-completions', managed: true, catalog: new Map(),
});

// An installed adapter may need a cloud project, tenant, OAuth or other setup.
// Expose only API-key routes with a fixed HTTPS origin and a chat catalog.
const KEY_PROVIDERS = [
  'openai', 'anthropic', 'google', 'openrouter', 'xai', 'minimax', 'minimax-cn',
  'mistral', 'groq', 'kimi-coding', 'moonshotai', 'moonshotai-cn', 'zai', 'zai-coding-cn',
  'qwen-token-plan', 'qwen-token-plan-cn', 'qwen-token-plan-individual', 'cerebras',
  'fireworks', 'huggingface', 'nvidia', 'together', 'baseten', 'ant-ling', 'meta',
  'vercel-ai-gateway', 'opencode', 'opencode-go', 'xiaomi', 'xiaomi-token-plan-ams',
  'xiaomi-token-plan-cn', 'xiaomi-token-plan-sgp',
];

const installed = new Map();
function readPiCatalog(dshBin) {
  const entry = fs.realpathSync(dshBin);
  const requireDsh = createRequire(entry);
  const adapter = requireDsh.resolve('@deepseek-ai/dsh-llm-pi-ai');
  if (installed.has(adapter)) return installed.get(adapter);
  // pi-ai publishes import-only exports. Resolve them relative to the adapter,
  // never relative to a user's current conversation or a provider's URL.
  const load = createRequire(adapter);
  const pkg = '@earendil-works/pi-ai';
  const root = load.resolve.paths(pkg).map(dir => path.join(dir, pkg))
    .find(dir => fs.existsSync(path.join(dir, 'package.json')));
  if (!root) throw new Error('Missing pi-ai');
  const exports = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).exports;
  const providers = exports['./providers/all']?.import || exports['./providers/*']?.import?.replace('*', 'all');
  const { builtinProviders, getBuiltinModels } = load(path.join(root, providers));
  const { getSupportedThinkingLevels } = load(path.join(root, exports['.'].import));
  const builtins = new Map(builtinProviders().map(p => [p.id, p]));
  const presets = new Map();
  for (const id of KEY_PROVIDERS) {
    const p = builtins.get(id);
    if (!p?.auth?.apiKey) continue;
    const models = getBuiltinModels(id);
    if (!models.length) continue;
    const apis = [...new Set(models.map(m => m.api))];
    const primary = models.find(m => m.api === 'openai-completions') || models[0];
    const baseUrl = primary.baseUrl || p.baseUrl;
    if (!baseUrl?.startsWith('https://') || /[{}]/.test(baseUrl)) continue;
    const catalog = new Map(models.map(m => [m.id, {
      ...m, efforts: m.reasoning ? getSupportedThinkingLevels(m).filter(v => v !== 'off') : [],
    }]));
    presets.set(id, {
      id, name: p.name, baseUrl, apiFormat: primary.api, apis, catalog,
      // Mixed catalogs have no single API for an unlisted model. Keep the
      // native route intact and give newly discovered ids their own wire API.
      mixed: apis.length > 1,
    });
  }
  installed.set(adapter, presets);
  return presets;
}

export function harnessCatalog(dshBin) {
  const out = new Map([[DEEPSEEK.id, DEEPSEEK], [COLAB.id, COLAB]]);
  if (!dshBin) return out;
  try {
    for (const [id, provider] of readPiCatalog(dshBin)) out.set(id, provider);
  } catch {
    // An older installation may only ship the official DeepSeek adapter.
    // Keep existing provider records intact while the other routes are offline.
  }
  return out;
}

export function providerPresets(catalog) {
  return [...catalog.values()].filter(p => !p.managed).map(p => ({
    id: p.id, name: p.name, baseUrl: p.baseUrl, apiFormat: p.apiFormat,
    protocols: p.apis || [p.apiFormat], catalogSize: p.catalog.size,
  }));
}

export function discoveryEndpoint(provider) {
  const base = provider.baseUrl.replace(/\/+$/, '');
  if (provider.preset === 'google') return base + '/models?pageSize=1000';
  if (provider.preset === 'mistral') return base + '/v1/models';
  if (provider.apiFormat === 'anthropic-messages') {
    return base + (/\/v1$/.test(base) ? '/models' : '/v1/models');
  }
  return base + '/models';
}

export function discoveryHeaders(provider) {
  if (provider.preset === 'google') return { 'x-goog-api-key': provider.apiKey };
  if (provider.preset === 'deepseek') return { 'x-api-key': provider.apiKey };
  if (provider.apiFormat === 'anthropic-messages') {
    return { 'x-api-key': provider.apiKey, 'anthropic-version': '2023-06-01' };
  }
  return { authorization: `Bearer ${provider.apiKey}` };
}
