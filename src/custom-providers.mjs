// Provider state, native Harness routes and per-turn credentials.
import fs from 'node:fs';
import { mkdir, rename, rm, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { qwenColabMode, colabWindow } from '../public/colab-runtime.js';
import { harnessCatalog, providerPresets, COLAB, DEEPSEEK } from './engines/harness-catalog.mjs';
import {
  cleanText, endpointTypes, fetchUpstreamModels, httpError, MAX_MODELS_PER_PROVIDER,
  modelsFromUpstream, normalizeEfforts, normalizeModel,
} from './provider-discovery.mjs';

export { fetchUpstreamModels, modelsFromUpstream, normalizeEfforts };
export const CUSTOM_MODEL_PREFIX = 'custom/';
export const DSH_PROVIDER_KEY_PREFIX = 'cwx_';
export const COLAB_MAX_OUTPUT_TOKENS = 32768;
export const CUSTOM_API_FORMATS = Object.freeze(['openai-completions', 'openai-responses', 'anthropic-messages']);
const DSH_SUPPORTED_EFFORTS = new Set(['none', 'off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']);
const PROVIDER_ID_RE = /^[a-z0-9][a-z0-9_]{0,31}$/;
const MAX_PROVIDERS = 64;
export function isCustomModel(model) {
  const value = String(model || '').trim();
  if (!value.startsWith(CUSTOM_MODEL_PREFIX)) return false;
  const rest = value.slice(CUSTOM_MODEL_PREFIX.length);
  const slash = rest.indexOf('/');
  return slash > 0 && slash < rest.length - 1;
}

export function parseCustomModel(model) {
  const value = String(model || '').trim();
  if (!isCustomModel(value)) return null;
  const rest = value.slice(CUSTOM_MODEL_PREFIX.length);
  const slash = rest.indexOf('/');
  const providerId = rest.slice(0, slash);
  const modelId = rest.slice(slash + 1);
  return {
    providerId,
    modelId,
  };
}

// The picker, launch request and native model declaration must share one set.
// A gateway may advertise levels the installed Harness cannot transmit.
export function dshModelEfforts(model) {
  const out = [];
  for (const effort of normalizeEfforts(model?.efforts)) {
    if (!DSH_SUPPORTED_EFFORTS.has(effort)) continue;
    const mapped = effort === 'none' ? 'off' : effort;
    if (!out.includes(mapped)) out.push(mapped);
  }
  return out;
}

export function resolveDshModelEffort(model, requested) {
  const supported = dshModelEfforts(model);
  if (!supported.length) return '';
  const rawWanted = String(requested || model?.defaultEffort || '').trim().toLowerCase();
  const wanted = rawWanted === 'none' ? 'off' : rawWanted;
  if (supported.includes(wanted)) return wanted;
  // Older Web catalogs offered ultra, but Harness has no such level. Preserve
  // the user's highest-strength intent using this model's actual highest level.
  if (wanted === 'ultra' && normalizeEfforts(model?.efforts).includes('ultra')) return supported.at(-1);
  if (wanted) throw httpError(400, 'CUSTOM_EFFORT_UNSUPPORTED', `该模型的 Harness 接口不支持思考强度 ${wanted}；可用：${supported.join(', ')}。`);
  const active = supported.filter((e) => e !== 'off');
  const pool = active.length ? active : supported;
  return pool[Math.floor(pool.length / 2)];
}

function modelApiFormat(provider, model) {
  const mapping = { openai: 'openai-completions', 'openai-response': 'openai-responses', anthropic: 'anthropic-messages' };
  const supported = endpointTypes(model.supportedEndpointTypes).map(type => mapping[type]).filter(Boolean);
  return supported.includes(provider.apiFormat) || supported.length === 0 ? provider.apiFormat : supported[0];
}

export function normalizeBaseUrl(value) {
  const raw = String(value || '').trim();
  let url;
  try {
    url = new URL(raw);
  } catch {
    throw httpError(400, 'CUSTOM_PROVIDER_INVALID', 'Base URL 无效，请填写完整的 http(s) 地址，例如 https://api.example.com/v1');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw httpError(400, 'CUSTOM_PROVIDER_INVALID', 'Base URL 只支持 http 或 https。');
  }
  if (url.username || url.password) {
    throw httpError(400, 'CUSTOM_PROVIDER_INVALID', 'Base URL 不能包含用户名或密码，请把密钥填在 API Key 中。');
  }
  url.hash = '';
  url.search = '';
  return url.toString().replace(/\/+$/, '');
}

export function dshApiKeyEnvForProvider(providerId) {
  const safe = String(providerId || '').toUpperCase().replace(/[^A-Z0-9_]/g, '_');
  return `CWEB_CUSTOM_API_KEY_${safe}`;
}

// Conservative local-model budgets; Flash prefill was observed exceeding 4m.
// Apply them to a turn's provider snapshot, never the shared gateway.
export function dshColabPolicy(modelId) {
  const mode = qwenColabMode(modelId);
  if (!mode) return null;
  const streamIdleTimeoutMs = mode === 'flash' ? 540_000 : 360_000;
  return {
    streamIdleTimeoutMs,
    timeoutMs: 1_800_000,
    maxRetries: 1,
    outerStallMs: streamIdleTimeoutMs + 30_000,
    progressStallMs: streamIdleTimeoutMs * 2 + 120_000,
  };
}


function normalizeProvider(raw, catalog, { stored = false } = {}) {
  const id = String(raw?.id || '').trim().toLowerCase();
  if (!PROVIDER_ID_RE.test(id)) {
    throw httpError(400, 'CUSTOM_PROVIDER_INVALID', '提供商 ID 只能使用小写字母、数字和下划线，最长 32 个字符，且以字母或数字开头。');
  }
  const presetId = String(raw.preset || '');
  const preset = catalog.get(presetId);
  if (presetId && !preset && !stored) throw httpError(400, 'CUSTOM_PROVIDER_UNAVAILABLE', '当前 Harness 未安装此提供商。');
  for (const reserved of [DEEPSEEK.id, COLAB.id]) {
    if ((id === reserved) !== (presetId === reserved)) throw httpError(400, 'CUSTOM_PROVIDER_RESERVED', '请使用对应的内置提供商。');
  }
  const apiKey = preset?.managed ? '' : String(raw.apiKey || '').trim();
  if (!apiKey && !preset?.managed) throw httpError(400, 'CUSTOM_PROVIDER_INVALID', '请填写 API Key。');
  if (/[\s\x00-\x1f\x7f]/.test(apiKey) || apiKey.length > 4096) throw httpError(400, 'CUSTOM_PROVIDER_INVALID', 'API Key 格式无效。');
  const apiFormat = preset?.apiFormat || raw.apiFormat || 'openai-completions';
  if (!presetId && !CUSTOM_API_FORMATS.includes(apiFormat)) throw httpError(400, 'CUSTOM_PROVIDER_INVALID', '不支持该接口格式。');
  const rows = Array.isArray(raw.models) ? raw.models : [];
  if (rows.length > MAX_MODELS_PER_PROVIDER) throw httpError(400, 'CUSTOM_PROVIDER_LIMIT', '模型数量超过上限。');
  const models = new Map();
  for (const row of rows) {
    const model = normalizeModel(row);
    if (model) models.set(model.id, model);
  }
  return {
    id,
    name: cleanText(raw.name || preset?.name || id, 60) || id,
    preset: presetId,
    baseUrl: preset?.baseUrl || normalizeBaseUrl(raw.baseUrl),
    apiFormat, ...(preset?.managed ? { managed: true } : { apiKey }),
    enabled: raw.enabled !== false,
    defaultEfforts: presetId ? [] : normalizeEfforts(raw.defaultEfforts),
    models: [...models.values()],
    source: raw.source === 'catalog' ? 'catalog' : raw.source === 'upstream' ? 'upstream' : 'manual',
    discoveredAt: Number(raw.discoveredAt) || null,
    updatedAt: Number(raw.updatedAt) || null,
  };
}

function maskKey(key) {
  if (!key) return '';
  return key.length <= 8 ? '••••' : `${key.slice(0, 3)}••••${key.slice(-4)}`;
}

export function publicProvider(provider, preset = null) {
  if (!provider) return null;
  const { apiKey, models, ...rest } = provider;
  const isColab = rest.preset === 'colab' || Boolean(rest.managed);
  return {
    ...rest, hasApiKey: Boolean(apiKey), apiKeyHint: rest.managed ? '' : maskKey(apiKey),
    ...((rest.preset && !preset) ? { unavailable: true } : {}),
    models: models.map(({ upstream, ...model }) => ({
      ...model, hasMetadata: upstream != null,
      protocol: preset?.catalog.get(model.id)?.api || (preset ? preset.apiFormat : modelApiFormat(provider, model)),
      ...(isColab ? { localOutputCap: Math.min(model.maxOutputTokens || COLAB_MAX_OUTPUT_TOKENS, COLAB_MAX_OUTPUT_TOKENS) } : {}),
    })),
  };
}

function wireRoute(provider, model, preset) {
  const native = preset && !preset.managed && (!preset.mixed || preset.catalog.has(model.id));
  if (native) return { id: preset.id, native: true, api: preset.catalog.get(model.id)?.api || preset.apiFormat };
  const api = preset ? preset.apiFormat : modelApiFormat(provider, model);
  if (!CUSTOM_API_FORMATS.includes(api)) throw httpError(400, 'CUSTOM_PROVIDER_PROTOCOL', '新模型缺少可用的 Harness 协议。');
  const suffix = api === provider.apiFormat ? '' : `-${api}`;
  return { id: `${DSH_PROVIDER_KEY_PREFIX}${provider.id}${suffix}`, native: false, api };
}

function declaredModel(model, { known, colab }) {
  const efforts = dshModelEfforts(model);
  const entry = { id: model.id, name: model.displayName || model.id };
  // A known model inherits the vendor's wire names, thinking level map,
  // compat flags and replay behavior. Never replace these with generic defaults.
  if (!known || Array.isArray(model.upstream?.input_modalities) || model.upstream?.capabilities?.vision) {
    entry.input = model.image ? ['text', 'image'] : ['text'];
  }
  if (!known) {
    // dsh-llm-pi-ai requires at least one thinking level beyond "off", and
    // dispatches thinkingLevelMap.off="none" when reasoningEffort is omitted.
    const hasActiveEffort = efforts.some((e) => e !== 'off');
    entry.reasoningEfforts = hasActiveEffort
      ? Object.fromEntries(efforts.map((e) => [e, e === 'off' ? 'none' : e]))
      : false;
  }
  if (model.contextWindow) entry.contextWindow = model.contextWindow;
  if (model.maxOutputTokens) entry.maxTokens = model.maxOutputTokens;
  else if (!known && model.contextWindow && model.contextWindow <= 131072) {
    entry.maxTokens = Math.min(32768, Math.max(1, Math.floor(model.contextWindow / 4)));
  }
  if (colab) entry.maxTokens = Math.min(model.maxOutputTokens || COLAB_MAX_OUTPUT_TOKENS, COLAB_MAX_OUTPUT_TOKENS,
    model.contextWindow ? Math.max(1, Math.floor(model.contextWindow / 2)) : COLAB_MAX_OUTPUT_TOKENS);
  return entry;
}

export function buildDshProvidersConfig(providers = [], activeModel = null, catalog = harnessCatalog()) {
  const out = {};
  for (const provider of providers) {
    if (!provider?.apiKey || provider.enabled === false || provider.preset === 'deepseek') continue;
    const preset = catalog.get(provider.preset);
    if (provider.preset && !preset) continue;
    for (const model of provider.models || []) {
      if (!model.id || model.enabled === false) continue;
      const route = wireRoute(provider, model, preset);
      const colab = provider.preset === 'colab';
      const local = colab && activeModel?.providerId === provider.id ? dshColabPolicy(activeModel.rawModel) : null;
      const group = out[route.id] ??= {
        displayName: provider.name,
        apiKeyEnv: dshApiKeyEnvForProvider(provider.id),
        // Omitting api AND baseURL keeps the installed adapter's dispatch,
        // including per-model origins within mixed catalogs.
        ...(route.native ? {} : {
          api: route.api, baseURL: provider.baseUrl, defaultMaxTokens: 65536,
          ...(route.api === 'openai-completions' ? { compat: { supportsUsageInStreaming: true } } : {}),
          streamIdleTimeoutMs: local?.streamIdleTimeoutMs ?? 240_000,
          timeoutMs: local?.timeoutMs ?? 900_000,
          retryPolicy: {
            mode: 'normal', maxRetries: local?.maxRetries ?? 3,
            backoff: { initialDelayMs: 2500, maxDelayMs: 45000, jitterRatio: 0.2 },
          },
        }),
        models: [],
      };
      group.models.push(declaredModel(model, { known: preset?.catalog.has(model.id), colab }));
    }
  }
  return out;
}
export function buildDshCompactionConfig(providersMap = {}, contextPolicy = null, nativeTarget = null) {
  const policyLimit = (contextPolicy?.enabled && Number.isFinite(contextPolicy.thresholdTokens) && contextPolicy.thresholdTokens > 0)
    ? Math.floor(contextPolicy.thresholdTokens)
    : null;
  const modelPolicies = [];
  for (const [providerKey, entry] of Object.entries(providersMap || {})) {
    const models = Array.isArray(entry?.models) ? entry.models : [];
    const flashSummarizer = models.find((m) => /^gemini-3\.8-flash$/i.test(String(m?.id || '')))?.id
      || models.find((m) => /flash/i.test(String(m?.id || '')))?.id
      || '';
    for (const model of models) {
      if (!model?.id) continue;
      const cw = Number(model.contextWindow) || 131072;
      const reservedOut = Number(model.maxTokens) || Number(entry?.defaultMaxTokens) || 65536;
      const messageBudget = Math.max(16384, cw - reservedOut);
      // Scale threshold dynamically by model contextWindow.
      // Reserve the 96k single-request cap strictly for Gemini large-window routes
      // that hit upstream Vertex per-minute token rate limits (>130k requests);
      // non-Gemini 500k–1M models (e.g. DeepSeek 1M, GPT-6.2 500k) cap at 500k so
      // multi-step tool loops never enter rapid re-compaction loops below 10% usage.
      const isGeminiLargeWindow = cw >= 500_000 && /^gemini-/i.test(String(model.id));
      const capacityThresholdTokens = isGeminiLargeWindow
        ? Math.min(Math.floor(cw * 0.65), 96_000)
        : cw >= 500_000
          ? Math.min(Math.floor(cw * 0.72), Math.max(16384, messageBudget - 16384), 500_000)
          : Math.min(Math.floor(cw * 0.72), Math.max(16384, messageBudget - 16384));
      // Local inference wait budgets must not reduce the usable context. In
      // particular, a fixed 64k cap repeatedly summarized a 262k Flash session
      // after only a few tool steps. Keep native, capacity-based compaction.
      const targetThresholdTokens = policyLimit
        ? Math.min(capacityThresholdTokens, policyLimit)
        : capacityThresholdTokens;
      const thresholdRatio = policyLimit ? Math.min(0.8, targetThresholdTokens / cw)
        : Number(Math.max(0.05, Math.min(0.8, targetThresholdTokens / cw)).toFixed(4));
      // Responses replays opaque reasoning alongside visible messages. Native
      // pressure uses reported usage, but retained-tail selection prices visible
      // content. A 66k visible tail was retaining 170–185k actual context and
      // retriggering summary after a handful of tools. Reserve a smaller tail
      // on Responses and 96k-capped Gemini routes, and cap large-window verbatim
      // tails at 100k so every compaction frees substantial headroom.
      const retainFraction = entry?.api === 'openai-responses' || providerKey === 'openai' || providerKey === 'xai'
        ? 0.15
        : (isGeminiLargeWindow ? 0.20 : 0.35);
      const retainTokens = Math.max(1, Math.min(Math.floor(targetThresholdTokens * retainFraction), 100_000));
      const headroomTokens = Math.min(16384, Math.max(4096, Math.floor(messageBudget * 0.15)));
      const policy = {
        provider: providerKey,
        model: model.id,
        thresholdRatio,
        headroomTokens,
        retainTokens,
        maxTokens: Math.min(16384, Math.max(1, Math.floor(targetThresholdTokens * 0.5))),
        compactionRetries: 2,
        maxOverflowRetries: 2,
      };
      if (flashSummarizer && /^gemini-/i.test(String(model.id))) {
        policy.summarizationProvider = providerKey;
        policy.summarizationModel = flashSummarizer;
      }
      modelPolicies.push(policy);
    }
  }
  // Built-in DeepSeek routes do not occur in the custom-provider map. Price
  // their absolute threshold against their own model window, not a 128K guess.
  if (policyLimit && nativeTarget?.provider && nativeTarget?.model && Number(nativeTarget.contextWindow) > 0) {
    const limit = Math.min(policyLimit, Math.floor(nativeTarget.contextWindow * 0.72));
    modelPolicies.push({ provider: nativeTarget.provider, model: nativeTarget.model,
      thresholdRatio: limit / nativeTarget.contextWindow,
      retainTokens: Math.max(1, Math.floor(limit * 0.22)),
      maxTokens: Math.min(16384, Math.max(1, Math.floor(limit * 0.5))),
    });
  }
  const defaultThresholdRatio = policyLimit
    ? Math.min(0.72, policyLimit / (Number(nativeTarget?.contextWindow) || 131072))
    : 0.72;
  return {
    auto: true,
    thresholdRatio: defaultThresholdRatio,
    headroomTokens: 16384,
    retainRatio: Math.min(0.22, defaultThresholdRatio * 0.4),
    maxTokens: policyLimit ? Math.min(16384, Math.max(1, Math.floor(policyLimit * 0.5))) : 16384,
    compactionRetries: 2,
    maxOverflowRetries: 2,
    ...(modelPolicies.length > 0 ? { modelPolicies } : {}),
  };
}


function requireAvailable(provider, catalog) {
  if (!provider) throw httpError(404, 'CUSTOM_PROVIDER_NOT_FOUND', '未找到该提供商。');
  if (provider.preset && !catalog.has(provider.preset)) throw httpError(409, 'CUSTOM_PROVIDER_UNAVAILABLE', '当前 Harness 缺少此原生提供商。');
  if (!provider.apiKey) throw httpError(503, 'CUSTOM_PROVIDER_KEY_UNAVAILABLE', '无法读取托管密钥，请检查本机服务配置。');
  return provider;
}

export class CustomProviderStore {
  constructor({ file, fetchImpl, dshBin, colabKeyFile = '' } = {}) {
    this.fileResolver = typeof file === 'function' ? file : () => file;
    this.dshBin = typeof dshBin === 'function' ? dshBin : () => dshBin;
    this.colabKeyFile = colabKeyFile;
    this.fetchImpl = fetchImpl;
    this.lock = Promise.resolve();
  }

  get file() { return String(this.fileResolver() || ''); }

  get catalog() {
    const bin = this.dshBin();
    if (!this.installed || bin !== this.installed.bin) this.installed = { bin, catalog: harnessCatalog(bin) };
    return this.installed.catalog;
  }

  presets() { return providerPresets(this.catalog); }

  #serialize(fn) {
    const run = this.lock.then(fn, fn);
    this.lock = run.catch(() => {});
    return run;
  }

  #managedKey() {
    try {
      const st = fs.lstatSync(this.colabKeyFile);
      if (!st.isFile() || st.size > 4096 || (st.mode & 0o077)) return '';
      const key = fs.readFileSync(this.colabKeyFile, 'utf8').trim();
      return /[\s\x00-\x1f\x7f]/.test(key) ? '' : key;
    } catch { return ''; }
  }

  #read() {
    const file = this.file;
    if (!file) return [];
    try {
      const st = fs.lstatSync(file);
      if (!st.isFile()) throw Error('Expected regular file');
      const revision = [file, st.ino, st.size, st.mtimeMs, st.ctimeMs].join(':');
      if (revision === this.cache?.revision) return this.cache.providers;
      const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (!Array.isArray(raw.providers)) throw Error('Invalid providers');
      const catalog = this.catalog;
      const providers = raw.providers.map(row => normalizeProvider(row, catalog, { stored: true }));
      if (new Set(providers.map(p => p.id)).size !== providers.length) throw Error('Duplicate provider');
      this.cache = { revision, providers };
      return providers;
    } catch (error) {
      if (error?.code === 'ENOENT') return [];
      throw httpError(500, 'CUSTOM_PROVIDER_STORE_INVALID', '提供商配置读取失败，已保留原文件。');
    }
  }

  listSync() {
    return this.#read().map(p => p.managed ? { ...p, apiKey: this.#managedKey() } : p);
  }

  get(id) { return this.listSync().find(p => p.id === id) || null; }

  observeColab(data) {
    if (!data?.state) return;
    const checked = Number(data.checkedAt || data.serverNow) || Date.now() / 1000;
    if (checked < (this.colabRuntime?.checked || 0)) return;
    this.colabRuntime = { checked, status: data };
  }

  liveColabWindow(id) {
    const info = this.colabRuntime;
    return info ? colabWindow(info.status, qwenColabMode(id)) : null;
  }

  async refreshColab(requested = '') {
    if (!this.readColabRuntime) return;
    let status;
    try {
      status = await this.readColabRuntime();
      this.observeColab(status);
    } catch {
      this.colabRuntime = null;
    }
    if (requested && (!colabWindow(status, qwenColabMode(requested)) || !this.liveColabWindow(requested))) {
      throw httpError(503, 'COLAB_CONTEXT_UNAVAILABLE', '未确认当前 Colab 模型的实际窗口，请等模型就绪后重试。');
    }
    return status;
  }

  listPublic() {
    return this.listSync().map(p => {
      const row = publicProvider(p, this.catalog.get(p.preset));
      if (p.preset === 'colab') {
        for (const model of row.models) {
          model.targetContextWindow = model.contextWindow;
          model.runtimeContextWindow = this.liveColabWindow(model.id);
          model.contextWindow = model.runtimeContextWindow || model.contextWindow;
        }
      }
      return row;
    });
  }

  modelMetadata(id, modelId) {
    const provider = this.get(id);
    const model = provider?.models.find(m => m.id === modelId);
    if (!model) throw httpError(404, 'CUSTOM_MODEL_NOT_FOUND', '未找到模型。');
    const catalog = this.catalog.get(provider.preset)?.catalog.get(modelId);
    return { id, model: modelId, upstream: model.upstream ?? null, catalog: catalog ?? null };
  }

  resolveModel(model) {
    const parsed = parseCustomModel(model);
    if (!parsed) return null;
    const provider = this.get(parsed.providerId);
    if (provider?.preset === 'deepseek') return null;
    const entry = provider?.models.find(m => m.id === parsed.modelId) || null;
    return { ...parsed, provider, model: entry };
  }

  officialKey() {
    const provider = this.get('deepseek');
    return provider?.preset === 'deepseek' && provider.enabled ? provider.apiKey : '';
  }

  // Each launch is derived synchronously from one snapshot. No sibling key is
  // mounted in a turn, even for two different accounts of the same vendor.
  launch(parsed, liveStatus = null) {
    if (parsed.platform === 'dsh') {
      const provider = this.get('deepseek');
      const key = provider?.enabled && provider.preset === 'deepseek' && provider.apiKey;
      const model = provider?.models.find(m => m.id === parsed.rawModel);
      if (!key || !model?.enabled) throw httpError(400, 'CUSTOM_MODEL_NOT_FOUND', '此 DeepSeek 模型未启用。');
      return {
        provider: 'deepseek-official', config: {}, model,
        env: { DEEPSEEK_API_KEY: key },
        api: 'deepseek-official', baseUrl: DEEPSEEK.baseUrl,
      };
    }
    const resolved = this.resolveModel(parsed.fullModel);
    const catalog = this.catalog;
    const provider = requireAvailable(resolved?.provider, catalog);
    if (provider.enabled === false || !resolved.model?.enabled) throw httpError(400, 'CUSTOM_MODEL_NOT_FOUND', '此模型未启用。');
    const actual = provider.preset === 'colab'
      ? (liveStatus ? colabWindow(liveStatus, qwenColabMode(parsed.fullModel)) : this.liveColabWindow(parsed.fullModel)) : null;
    const model = actual ? { ...resolved.model, contextWindow: actual } : resolved.model;
    const preset = catalog.get(provider.preset);
    const route = wireRoute(provider, model, preset);
    const config = buildDshProvidersConfig([{ ...provider, models: [model] }], parsed, catalog);
    return {
      provider: route.id, config, model, api: route.api,
      baseUrl: preset?.catalog.get(model.id)?.baseUrl || provider.baseUrl,
      env: { [dshApiKeyEnvForProvider(provider.id)]: provider.apiKey },
    };
  }

  buildDshProviders(activeModel = null) {
    if (activeModel) return this.launch(activeModel).config;
    return buildDshProvidersConfig(this.listSync(), null, this.catalog);
  }

  // Summary routing requires an unambiguous Chat Completions model.
  chatCompletionTarget(wanted) {
    const value = String(wanted || '').trim();
    if (!value) return null;
    const custom = parseCustomModel(value);
    const official = value.startsWith('dsh/');
    const id = custom?.modelId || (official ? value.slice(4) : value);
    const candidates = [];
    for (const p of this.#read()) {
      if (!p.enabled || !p.apiKey || p.managed || (custom && custom.providerId !== p.id)) continue;
      if (official && p.preset !== 'deepseek') continue;
      const m = p.models.find(m => m.id === id && m.enabled);
      if (!m) continue;
      if (p.preset === 'deepseek') {
        if (!custom) return { provider: { ...p, apiFormat: 'openai-completions' }, modelId: id };
        continue;
      }
      const preset = this.catalog.get(p.preset);
      if (p.preset && !preset) continue;
      const route = wireRoute(p, m, preset);
      if (route.api !== 'openai-completions') continue;
      candidates.push({ provider: { ...p, apiFormat: route.api, baseUrl: preset?.catalog.get(id)?.baseUrl || p.baseUrl }, modelId: id });
    }
    return candidates.length === 1 ? candidates[0] : null;
  }

  async #write(providers) {
    const file = this.file;
    if (!file) throw httpError(500, 'CUSTOM_PROVIDER_STORE_UNAVAILABLE', '提供商配置文件路径不可用。');
    await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
    const tmp = `${file}.${randomUUID()}.tmp`;
    const stored = providers.map(p => p.managed ? { ...p, apiKey: undefined } : p);
    try {
      await writeFile(tmp, JSON.stringify({ version: 2, providers: stored }) + '\n', { mode: 0o600, flag: 'wx' });
      await rename(tmp, file);
      this.cache = null;
    } finally {
      await rm(tmp, { force: true });
    }
  }

  #candidate(input) {
    const catalog = this.catalog;
    const id = String(input?.id || input?.preset || '').trim().toLowerCase().replaceAll('-', '_');
    const providers = this.#read();
    const previous = providers.find(p => p.id === id);
    if (previous?.managed || id === 'colab' || input?.preset === 'colab') throw httpError(400, 'CUSTOM_PROVIDER_MANAGED', 'Colab 由本机服务托管。');
    if (!previous && providers.length >= MAX_PROVIDERS) throw httpError(400, 'CUSTOM_PROVIDER_LIMIT', `最多只能配置 ${MAX_PROVIDERS} 个提供商。`);
    const preset = String(input?.preset ?? previous?.preset ?? '');
    if (previous && previous.preset !== preset) throw httpError(400, 'CUSTOM_PROVIDER_INVALID', '提供商类型无法修改，请另行添加。');
    const key = String(input?.apiKey || '').trim();
    const merged = { ...previous, ...input, id, preset, apiKey: key || previous?.apiKey };
    if (!preset && previous && previous.baseUrl !== normalizeBaseUrl(merged.baseUrl) && !key) {
      throw httpError(400, 'CUSTOM_PROVIDER_INVALID', '修改 Base URL 时请重新填写 API Key，避免把旧密钥发往新地址。');
    }
    return normalizeProvider(merged, catalog);
  }

  async #commit(provider) {
    const providers = this.#read();
    const updated = { ...provider, updatedAt: Date.now() };
    const next = providers.some(p => p.id === provider.id)
      ? providers.map(p => p.id === provider.id ? updated : p) : [...providers, updated];
    await this.#write(next);
    return updated;
  }

  async save(input, { discover = false, create = false } = {}) {
    return this.#serialize(async () => {
      if (create && this.get(String(input?.id || input?.preset || '').toLowerCase().trim().replaceAll('-', '_'))) {
        throw httpError(409, 'CUSTOM_PROVIDER_EXISTS', '提供商已存在，请刷新后重试。');
      }
      const provider = this.#candidate(input);
      const current = this.get(provider.id);
      const changed = current && (provider.baseUrl !== current.baseUrl || provider.apiKey !== current.apiKey);
      // A failed refresh or key rotation cannot replace the last working key.
      if (input?.modelIds !== undefined) {
        const ids = input.modelIds;
        if (provider.preset || !Array.isArray(ids) || !ids.length || ids.length > MAX_MODELS_PER_PROVIDER
            || ids.some(id => typeof id !== 'string' || !normalizeModel({ id }))) {
          throw httpError(400, 'CUSTOM_PROVIDER_INVALID', '请填写有效的兼容接口模型 ID。');
        }
        const models = modelsFromUpstream(ids, { defaultEfforts: provider.defaultEfforts,
          previousModels: changed ? [] : provider.models, catalogOnly: true });
        return this.#commit({ ...provider, models, source: 'manual', discoveredAt: null });
      }
      if (discover) return this.#commit(await this.#discover(provider));
      if (changed && !input?.models) {
        provider.models = [];
        provider.discoveredAt = null;
        provider.source = 'manual';
      }
      return this.#commit(provider);
    });
  }

  async updateModels(id, patches) {
    return this.#serialize(async () => {
      const provider = requireAvailable(this.get(id), this.catalog);
      const byId = new Map((Array.isArray(patches) ? patches : []).map(p => [String(p?.id || ''), p]));
      const models = provider.models.map(model => {
        const patch = byId.get(model.id);
        if (!patch) return model;
        const next = { ...model };
        if (typeof patch.enabled === 'boolean') next.enabled = patch.enabled;
        if (!provider.preset && Array.isArray(patch.efforts)) {
          next.efforts = normalizeEfforts(patch.efforts);
          next.effortSource = 'manual';
        }
        if (typeof patch.defaultEffort === 'string') next.defaultEffort = patch.defaultEffort;
        if (typeof patch.displayName === 'string' && patch.displayName.trim()) {
          next.displayName = cleanText(patch.displayName);
          next.manualLabel = true;
        }
        return normalizeModel(next);
      });
      return this.#commit({ ...provider, models });
    });
  }

  async remove(id) {
    return this.#serialize(async () => {
      const current = this.get(id);
      if (!current) throw httpError(404, 'CUSTOM_PROVIDER_NOT_FOUND', '未找到该提供商。');
      if (current.managed) throw httpError(400, 'CUSTOM_PROVIDER_MANAGED', 'Colab 由本机服务托管。');
      await this.#write(this.#read().filter(p => p.id !== id));
      return true;
    });
  }

  async #discover(provider) {
    const preset = this.catalog.get(provider.preset);
    let body, catalogOnly = false;
    try {
      body = await fetchUpstreamModels(provider, { fetchImpl: this.fetchImpl || globalThis.fetch });
    } catch (error) {
      if (provider.source === 'upstream' || !preset?.catalog.size ||
          ![404, 405, 501].includes(error.upstreamStatus)) throw error;
      body = { data: [...preset.catalog.keys()] };
      catalogOnly = true;
    }
    // Persist the configured capacity only. A smaller runtime is scoped to its GPU session.
    if (provider.preset === 'colab' && Array.isArray(body?.data)) {
      for (const row of body.data) {
        if (Number.isSafeInteger(row?.configured_context_window) && row.configured_context_window > 0) {
          row.context_window = row.configured_context_window;
          delete row.runtime_context_window;
        }
      }
    }
    const models = modelsFromUpstream(body, {
      defaultEfforts: provider.defaultEfforts, previousModels: provider.models, preset, catalogOnly,
    });
    if (!models.length && provider.models.length) throw httpError(502, 'CUSTOM_PROVIDER_DISCOVERY_EMPTY', '上游返回空目录，已保留原模型。');
    return { ...provider, models, source: catalogOnly ? 'catalog' : 'upstream', discoveredAt: Date.now() };
  }

  async discover(id) {
    return this.#serialize(async () => {
      const provider = requireAvailable(this.get(id), this.catalog);
      return this.#commit(await this.#discover(provider));
    });
  }

  async provisionColab() {
    return this.#serialize(async () => {
      const current = this.get('colab');
      if (current) return current;
      const provider = normalizeProvider({ id: 'colab', preset: 'colab' }, this.catalog);
      const configured = requireAvailable({ ...provider, apiKey: this.#managedKey() }, this.catalog);
      return this.#commit(await this.#discover(configured));
    });
  }
}
