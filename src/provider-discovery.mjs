import { discoveryEndpoint, discoveryHeaders } from './engines/harness-catalog.mjs';

const MAX_DISCOVERY_BYTES = 16 * 1024 * 1024;
const MAX_PAGES = 100;
export const MAX_MODELS_PER_PROVIDER = 5000;
const EFFORT_RE = /^[a-z][a-z0-9_-]{0,23}$/;
const EFFORT_ORDER = ['none', 'off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
const NON_CHAT_MODEL_TYPES = new Set([
  'embedding', 'embeddings', 'rerank', 'reranking', 'image', 'video',
  'speech', 'audio', 'tts', 'transcription', 'stt', 'realtime',
  'moderation', 'evaluation', 'extraction',
]);

export function httpError(status, code, message) {
  return Object.assign(new Error(message), { status, code });
}

export function normalizeEfforts(values) {
  if (!Array.isArray(values)) return [];
  const out = [];
  for (const raw of values) {
    const candidate = typeof raw === 'string' ? raw : (raw && typeof raw === 'object' ? (raw.effort ?? raw.reasoningEffort ?? raw.value) : '');
    const value = String(candidate || '').trim().toLowerCase();
    if (!EFFORT_RE.test(value) || out.includes(value)) continue;
    out.push(value);
  }
  const rank = (v) => {
    const i = EFFORT_ORDER.indexOf(v);
    return i < 0 ? EFFORT_ORDER.length : i;
  };
  return out.sort((a, b) => rank(a) - rank(b));
}

function cleanModelId(value) {
  const id = String(value ?? '').trim();
  if (!id || id.length > 200 || /[\s#\u0000-\u001f]/.test(id)) return '';
  return id;
}

export function cleanText(value, max = 120) {
  return String(value ?? '').replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, max);
}

function positiveInt(value) {
  const n = Number(value);
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}

export function endpointTypes(value) {
  return Array.isArray(value)
    ? [...new Set(value.filter(v => typeof v === 'string' && /^[a-z0-9_-]{1,64}$/.test(v)))].slice(0, 32)
    : [];
}

function upstreamEfforts(entry) {
  const caps = entry?.capabilities && typeof entry.capabilities === 'object' ? entry.capabilities : null;
  const reasoning = caps?.reasoning && typeof caps.reasoning === 'object' ? caps.reasoning : null;
  if (reasoning) {
    const status = String(reasoning.status || '').toLowerCase();
    const efforts = normalizeEfforts(reasoning.efforts);
    if (efforts.length) return { efforts, source: 'upstream' };
    if (['unsupported', 'none', 'disabled', 'not_supported'].includes(status)) return { efforts: [], source: 'none' };
    if (['known', 'supported'].includes(status) && Array.isArray(reasoning.efforts) && reasoning.efforts.length === 0) {
      return { efforts: [], source: 'none' };
    }
  }
  if (entry?.reasoning === false || caps?.thinking?.supported === false) return { efforts: [], source: 'upstream' };
  const candidates = [
    entry?.effort?.supported_levels,
    entry?.capabilities?.effort?.supported_levels,
    entry?.supported_reasoning_levels,
    entry?.supportedReasoningEfforts,
    entry?.reasoning_efforts,
    entry?.reasoningEfforts,
  ];
  for (const list of candidates) {
    const efforts = normalizeEfforts(list);
    if (efforts.length) return { efforts, source: 'upstream' };
  }
  if (Array.isArray(entry?.reasoning_options)) {
    for (const option of entry.reasoning_options) {
      if (option?.type === 'effort') {
        const efforts = normalizeEfforts(option.values);
        if (efforts.length) return { efforts, source: 'upstream' };
      }
    }
  }
  return null;
}

function upstreamContextWindow(entry) {
  return positiveInt(entry?.context_window)
    ?? positiveInt(entry?.contextWindow)
    ?? positiveInt(entry?.max_input_tokens)
    ?? positiveInt(entry?.inputTokenLimit)
    ?? positiveInt(entry?.context_length)
    ?? positiveInt(entry?.max_context_length)
    ?? positiveInt(entry?.max_context_window)
    ?? positiveInt(entry?.top_provider?.context_length)
    ?? positiveInt(entry?.limit?.context);
}


function inputModalities(entry, catalog) {
  const input = entry?.input_modalities ?? entry?.inputModalities
    ?? entry?.architecture?.input_modalities ?? entry?.modalities?.input;
  if (Array.isArray(input)) return input.map(v => String(v).toLowerCase());
  const image = entry?.capabilities?.vision?.supported ?? entry?.capabilities?.image_input;
  if (typeof image === 'boolean') return image ? ['text', 'image'] : ['text'];
  return catalog?.input || ['text'];
}

function supportsChat(entry, id) {
  if (Array.isArray(entry?.supportedGenerationMethods)) {
    return entry.supportedGenerationMethods.some(m => ['generateContent', 'streamGenerateContent'].includes(m));
  }
  const rawType = typeof entry?.type === 'string' ? entry.type.trim().toLowerCase() : '';
  if (rawType && NON_CHAT_MODEL_TYPES.has(rawType)) return false;
  const output = entry?.architecture?.output_modalities ?? entry?.output_modalities ?? entry?.modalities?.output;
  if (Array.isArray(output) && !output.includes('text')) return false;
  if (entry?.capabilities?.completion_chat === false) return false;
  return !/(?:^|[-_/:])(embeddings?|rerank|reranker|bge|whisper|tts|moderation|dall-e|realtime|transcribe|sora|image)(?:$|[-_/:0-9])/i.test(id);
}

export function normalizeModel(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const id = cleanModelId(raw.id);
  if (!id) return null;
  const efforts = normalizeEfforts(raw.efforts);
  const types = endpointTypes(raw.supportedEndpointTypes);
  return {
    id,
    displayName: cleanText(raw.displayName || id) || id,
    efforts,
    ...(efforts.includes(raw.defaultEffort) ? { defaultEffort: raw.defaultEffort } : {}),
    effortSource: ['upstream', 'manual', 'default', 'catalog', 'none'].includes(raw.effortSource) ? raw.effortSource : 'default',
    ...(types.length ? { supportedEndpointTypes: types } : {}),
    contextWindow: positiveInt(raw.contextWindow),
    maxOutputTokens: positiveInt(raw.maxOutputTokens),
    image: raw.image === true,
    enabled: raw.enabled !== false,
    ...(raw.nonChat ? { nonChat: true } : {}),
    ...(raw.manualLabel ? { manualLabel: true } : {}),
    ...(raw.upstream != null ? { upstream: raw.upstream } : {}),
  };
}

function listOf(body) {
  return Array.isArray(body?.data) ? body.data : Array.isArray(body?.models) ? body.models : Array.isArray(body) ? body : null;
}

export function modelsFromUpstream(body, { defaultEfforts = [], previousModels = [], preset = null, catalogOnly = false } = {}) {
  const list = listOf(body);
  if (!list) throw httpError(502, 'CUSTOM_PROVIDER_DISCOVERY_FAILED', '上游 /models 返回的不是模型列表。');
  const previous = new Map(previousModels.map(m => [m.id, m]));
  const models = [];
  const seen = new Set();
  for (const entry of list) {
    const rawId = typeof entry === 'string' ? entry : (entry?.id ?? entry?.model ?? entry?.name);
    const id = cleanModelId(preset?.id === 'google' ? String(rawId ?? '').replace(/^models\//, '') : rawId);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const base = preset?.catalog?.get(id);
    const prior = previous.get(id);
    const nonChat = !supportsChat(entry, id);
    const discovered = upstreamEfforts(entry);
    let efforts = normalizeEfforts(defaultEfforts);
    let source = efforts.length ? 'default' : 'none';
    if (prior?.effortSource === 'manual' && !preset) {
      efforts = prior.efforts;
      source = 'manual';
    } else if (discovered) {
      ({ efforts, source } = discovered);
    } else if (base) {
      efforts = base.efforts;
      source = 'catalog';
    }
    const label = entry?.display_name || entry?.displayName || entry?.name || base?.name || id;
    const manualLabel = prior?.manualLabel || (prior?.displayName && !prior.upstream && prior.displayName !== id && !preset);
    const contextWindow = upstreamContextWindow(entry) ?? base?.contextWindow;
    const explicitMaxOutput = positiveInt(entry?.max_output_tokens)
      ?? positiveInt(entry?.outputTokenLimit)
      ?? positiveInt(entry?.maxOutputTokens)
      ?? positiveInt(entry?.top_provider?.max_completion_tokens)
      ?? positiveInt(entry?.limit?.output);
    const fallbackMaxTokens = positiveInt(entry?.max_tokens);
    // Aggregators such as Vercel AI Gateway use `max_tokens`, occasionally echoing `context_window`.
    // Ignore `max_tokens >= contextWindow` so compaction retains usable message headroom.
    const maxOutputTokens = explicitMaxOutput
      ?? (fallbackMaxTokens && (!contextWindow || fallbackMaxTokens < contextWindow) ? fallbackMaxTokens : null)
      ?? positiveInt(base?.maxTokens);
    models.push(normalizeModel({
      id, displayName: manualLabel ? prior.displayName : label, manualLabel,
      contextWindow,
      maxOutputTokens,
      image: inputModalities(entry, base).includes('image'),
      enabled: prior ? prior.enabled !== false : !nonChat,
      nonChat,
      efforts,
      defaultEffort: entry?.effort?.default_level ?? entry?.default_reasoning_effort ?? prior?.defaultEffort,
      effortSource: source,
      supportedEndpointTypes: entry?.supported_endpoint_types ?? prior?.supportedEndpointTypes,
      upstream: catalogOnly ? undefined : entry,
    }));
    if (models.length > MAX_MODELS_PER_PROVIDER) throw discoveryError('上游模型过多，已保留原目录。');
  }
  if (list.length && !models.length) throw discoveryError('上游没有返回有效的模型 ID，已保留原目录。');
  return models;
}

function discoveryError(message, upstreamStatus) {
  return Object.assign(httpError(502, 'CUSTOM_PROVIDER_DISCOVERY_FAILED', message), { upstreamStatus });
}

// Retain vendor extensions as data. A provider that echoes credentials must
// never put those credentials in the browser, a model label or the manifest.
export function redactProviderData(value, key, depth = 0) {
  if (depth > 64) throw discoveryError('上游模型字段嵌套过深。');
  if (typeof value === 'string') return key && (value === key || (key.length >= 6 && value.includes(key))) ? value.replaceAll(key, '[redacted]') : value;
  if (!value || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(v => redactProviderData(v, key, depth + 1));
  return Object.fromEntries(Object.entries(value).map(([name, v]) => [
    redactProviderData(name, key, depth + 1),
    /^(?:authorization|proxy-authorization|cookie|set-cookie|(?:x-)?(?:goog-)?api[_-]?key|access[_-]?token|refresh[_-]?token|password|secret)$/i.test(name)
      ? '[redacted]' : redactProviderData(v, key, depth + 1),
  ]));
}

async function readPage(response, budget) {
  const reader = response.body?.getReader?.();
  if (!reader) {
    const data = await response.json();
    budget.bytes -= Buffer.byteLength(JSON.stringify(data));
    if (budget.bytes < 0) throw discoveryError('上游模型列表过大。');
    return data;
  }
  const chunks = [];
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    budget.bytes -= value.byteLength;
    if (budget.bytes < 0) {
      await reader.cancel().catch(() => {});
      throw discoveryError('上游模型列表过大。');
    }
    chunks.push(value);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

export async function fetchUpstreamModels(provider, { fetchImpl = globalThis.fetch, timeoutMs = 30_000 } = {}) {
  const start = discoveryEndpoint(provider);
  const signal = AbortSignal.timeout(timeoutMs);
  const budget = { bytes: MAX_DISCOVERY_BYTES };
  const seen = new Set();
  const data = [];
  let url = start;
  for (let i = 0; i < MAX_PAGES; i++) {
    if (seen.has(url)) throw discoveryError('上游模型分页游标重复，已保留原目录。');
    seen.add(url);
    let response;
    try {
      response = await fetchImpl(url, {
        method: 'GET', headers: { accept: 'application/json', ...discoveryHeaders(provider) },
        redirect: 'error', signal,
      });
    } catch {
      throw discoveryError(signal.aborted ? '读取上游模型超时。' : '无法连接上游模型接口，请检查地址和网络。');
    }
    if (!response.ok) {
      await response.body?.cancel?.().catch(() => {});
      const auth = [401, 403].includes(response.status) ? '，请检查 API Key 和访问权限' : '';
      throw discoveryError(`上游模型接口返回 HTTP ${response.status}${auth}。`, response.status);
    }
    let body;
    try {
      body = await readPage(response, budget);
    } catch (error) {
      if (error?.status) throw error;
      throw discoveryError('上游模型列表不是有效 JSON。');
    }
    const rows = listOf(body);
    if (!rows) throw discoveryError('上游 /models 返回的不是模型列表。');
    data.push(...rows);
    const token = body.nextPageToken || body.next_page_token;
    if (!token && !body.has_more) {
      // Model documents are keyed by field name. Never use an upstream-supplied
      // link as the next address for an authenticated request.
      return { data: redactProviderData(data, provider.apiKey) };
    }
    const cursor = token || body.last_id || rows.at(-1)?.id;
    if (typeof cursor !== 'string' || !cursor || cursor.length > 8192) throw discoveryError('上游没有提供有效的分页游标。');
    const next = new URL(start);
    next.searchParams.set(token ? (body.nextPageToken ? 'pageToken' : 'page_token')
      : provider.apiFormat === 'anthropic-messages' ? 'after_id' : 'after', cursor);
    url = next.href;
  }
  throw discoveryError('上游模型列表分页过多，已保留原目录。');
}
