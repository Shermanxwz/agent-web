import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { CUSTOM_MODEL_PREFIX, parseCustomModel } from './custom-providers.mjs';

const envPath = name => {
  const value = process.env[name]?.trim();
  return value ? path.resolve(value) : '';
};
export const DEFAULT_SUMMARY_ENV_FILE = envPath('CWEB_MEMORYBRIDGE_SUMMARY_ENV_FILE');
export function memoryRoutingEnabled() {
  if (!DEFAULT_SUMMARY_ENV_FILE) return false;
  try { return fs.statSync(DEFAULT_SUMMARY_ENV_FILE).isFile(); } catch { return false; }
}
export const DEFAULT_CORE_ENV_FILE = envPath('CWEB_MEMORYBRIDGE_CORE_ENV_FILE');
export const DEFAULT_PRIMARY_KEY_FILE = envPath('CWEB_MEMORYBRIDGE_PRIMARY_KEY_FILE') || (DEFAULT_SUMMARY_ENV_FILE ? DEFAULT_SUMMARY_ENV_FILE + '.key' : '');
export const DEFAULT_LAST_RUN_FILE = envPath('CWEB_MEMORYBRIDGE_LAST_RUN_FILE');
export const DEFAULT_QDRANT_URL = process.env.CWEB_MEMORYBRIDGE_QDRANT_URL || 'http://127.0.0.1:6333';
export const DEFAULT_OLLAMA_BASE_URL = process.env.CWEB_MEMORYBRIDGE_OLLAMA_URL || 'http://127.0.0.1:11434';
export const DEFAULT_AGY_BIN = process.env.CWEB_AGY_BIN || 'agy';
export const DEFAULT_FALLBACK_MODEL = 'qwen3:4b-instruct';
export const DEFAULT_EMBEDDING_MODEL = 'qwen3-embedding:0.6b';

const AGY_MODEL_CHOICES = Object.freeze([
  { value: 'agy/claude-sonnet-5-5-low', label: 'Antigravity · Claude Sonnet 5.5 Low', kind: 'agy', modelId: 'claude-sonnet-5-5-low' },
]);

const HTTP_PROVIDERS = new Set(['vercel', 'openai', 'http']);

function httpError(status, code, message) {
  return Object.assign(new Error(message), { status, code });
}

function normalizeUrl(raw) {
  return String(raw || '').trim().replace(/\/+$/, '');
}

export function parseEnvFile(text) {
  const values = Object.create(null);
  for (const rawLine of String(text || '').split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq <= 0) continue;
    const key = trimmed.slice(0, eq).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
    let val = trimmed.slice(eq + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    values[key] = val;
  }
  return values;
}

export function updateEnvText(originalText, updates, removeKeys = []) {
  const removeSet = new Set(removeKeys);
  const pending = new Map(Object.entries(updates).filter(([, v]) => v !== undefined && v !== null));
  const lines = String(originalText || '').split(/\r?\n/);
  while (lines.length && lines[lines.length - 1] === '') lines.pop();
  const output = [];
  for (const line of lines) {
    const trimmed = line.trim();
    const eq = trimmed.indexOf('=');
    if (trimmed && !trimmed.startsWith('#') && eq > 0) {
      const key = trimmed.slice(0, eq).trim();
      if (removeSet.has(key) && !pending.has(key)) continue;
      if (pending.has(key)) {
        output.push(`${key}=${pending.get(key)}`);
        pending.delete(key);
        continue;
      }
    }
    output.push(line);
  }
  for (const [key, val] of pending.entries()) {
    output.push(`${key}=${val}`);
  }
  return output.join('\n') + '\n';
}

function atomicWriteFile(filePath, content, { mode = 0o600 } = {}) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  let existingMode = mode;
  let existingUid = null;
  let existingGid = null;
  try {
    const st = fs.lstatSync(filePath);
    if (st.isSymbolicLink()) throw httpError(400, 'UNSAFE_SYMLINK', `拒绝写入符号链接: ${path.basename(filePath)}`);
    existingMode = st.mode & 0o777;
    existingUid = st.uid;
    existingGid = st.gid;
  } catch (err) {
    if (err?.code !== 'ENOENT') throw err;
  }
  const targetMode = mode === 0o600 ? 0o600 : existingMode;
  const tmp = `${filePath}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  try {
    fs.writeFileSync(tmp, content, { encoding: 'utf8', mode: targetMode, flag: 'wx' });
    fs.chmodSync(tmp, targetMode);
    if (existingUid !== null && existingGid !== null && typeof process.getuid === 'function' && process.getuid() === 0) {
      try { fs.chownSync(tmp, existingUid, existingGid); } catch { /* ignore */ }
    }
    fs.renameSync(tmp, filePath);
  } catch (err) {
    try { fs.rmSync(tmp, { force: true }); } catch { /* ignore */ }
    throw err;
  }
}

function readEnvSafe(filePath) {
  try {
    const st = fs.lstatSync(filePath);
    if (!st.isFile()) return { exists: false, raw: '', values: Object.create(null) };
    const raw = fs.readFileSync(filePath, 'utf8');
    return { exists: true, raw, values: parseEnvFile(raw) };
  } catch {
    return { exists: false, raw: '', values: Object.create(null) };
  }
}

function collectProviderChatOptions(customProviders) {
  if (!customProviders || typeof customProviders.listSync !== 'function') return [];
  const options = [];
  const seen = new Set();
  for (const p of customProviders.listSync()) {
    if (!p?.enabled || !p?.apiKey || p?.managed) continue;
    const models = Array.isArray(p.models) ? p.models : [];
    for (const m of models) {
      if (!m?.enabled || !m?.id) continue;
      const value = p.preset === 'deepseek'
        ? `dsh/${m.id}`
        : `${CUSTOM_MODEL_PREFIX}${p.id}/${m.id}`;
      const target = typeof customProviders.chatCompletionTarget === 'function'
        ? customProviders.chatCompletionTarget(value)
        : null;
      if (!target || seen.has(value)) continue;
      seen.add(value);
      const displayName = String(p.name || p.id || '').trim();
      options.push({
        value,
        label: `${displayName} · ${m.id}`,
        kind: 'http',
        providerId: p.id,
        providerName: displayName,
        modelId: m.id,
        baseUrl: normalizeUrl(target.provider?.baseUrl || p.baseUrl),
      });
    }
  }
  return options;
}

function resolveCurrentDailyPrimary(envValues, customProviders) {
  const provider = String(envValues.MEMORYBRIDGE_SUMMARY_PRIMARY_PROVIDER || '').trim().toLowerCase();
  const model = String(envValues.MEMORYBRIDGE_SUMMARY_PRIMARY_MODEL || '').trim();
  if (!provider || !model) return 'local';
  if (provider === 'agy') return `agy/${model}`;
  if (HTTP_PROVIDERS.has(provider)) {
    const boundId = String(envValues.MEMORYBRIDGE_SUMMARY_PRIMARY_CUSTOM_PROVIDER_ID || '').trim().toLowerCase();
    const baseUrl = normalizeUrl(envValues.MEMORYBRIDGE_SUMMARY_PRIMARY_BASE_URL || '');
    const providers = customProviders && typeof customProviders.listSync === 'function' ? customProviders.listSync() : [];
    let matched = boundId ? providers.find((p) => p.id === boundId) : null;
    if (!matched && baseUrl) {
      matched = providers.find((p) => normalizeUrl(p.baseUrl) === baseUrl) || null;
    }
    if (matched) {
      return matched.preset === 'deepseek' ? `dsh/${model}` : `${CUSTOM_MODEL_PREFIX}${matched.id}/${model}`;
    }
    return `${provider}/${model}`;
  }
  return 'local';
}

async function fetchOllamaModels(ollamaBaseUrl, fetchImpl) {
  const clean = normalizeUrl(ollamaBaseUrl || DEFAULT_OLLAMA_BASE_URL);
  if (!clean) return [];
  try {
    const res = await fetchImpl(`${clean}/api/tags`, { signal: AbortSignal.timeout(2500) });
    if (!res?.ok) return [];
    const data = await res.json();
    const models = Array.isArray(data?.models) ? data.models : [];
    return models
      .map((m) => String(m?.name || m?.model || '').trim())
      .filter((name) => name && !/embed/i.test(name));
  } catch {
    return [];
  }
}

async function fetchQdrantTotalPoints(qdrantUrl, fetchImpl) {
  const clean = normalizeUrl(qdrantUrl || DEFAULT_QDRANT_URL);
  if (!clean) return null;
  let total = 0;
  let anyOk = false;
  for (const col of ['memorybridge_raw', 'memorybridge_fallback']) {
    try {
      const res = await fetchImpl(`${clean}/collections/${col}`, { signal: AbortSignal.timeout(2500) });
      if (!res?.ok) continue;
      const data = await res.json();
      const count = Number(data?.result?.points_count);
      if (Number.isFinite(count) && count >= 0) {
        total += count;
        anyOk = true;
      }
    } catch { /* ignore */ }
  }
  return anyOk ? total : null;
}

function readLastRunStatus(lastRunFile) {
  try {
    const st = fs.lstatSync(lastRunFile);
    if (!st.isFile() || st.size > 256 * 1024) return null;
    const raw = JSON.parse(fs.readFileSync(lastRunFile, 'utf8'));
    if (!raw || typeof raw !== 'object') return null;
    const queued = Number(raw.queued ?? raw.added ?? 0);
    const consolidationAccepted = Number(raw.consolidation_accepted ?? 0);
    return {
      ok: Boolean(raw.ok),
      added: Number.isFinite(queued) ? queued : 0,
      consolidationAccepted: Number.isFinite(consolidationAccepted) ? consolidationAccepted : 0,
      finishedAt: typeof raw.finished_at === 'string' ? raw.finished_at : '',
      errors: Number(raw.errors || 0),
      consolidationErrors: Number(raw.consolidation_errors || 0),
    };
  } catch {
    return null;
  }
}

function httpProviderTag(baseUrl, providerName = '') {
  const hay = `${baseUrl} ${providerName}`.toLowerCase();
  if (hay.includes('vercel')) return 'vercel';
  return 'openai';
}

export async function getMemoryBridgeRoutingSnapshot({
  customProviders,
  summaryEnvFile = DEFAULT_SUMMARY_ENV_FILE,
  coreEnvFile = DEFAULT_CORE_ENV_FILE,
  lastRunFile = DEFAULT_LAST_RUN_FILE,
  qdrantUrl = DEFAULT_QDRANT_URL,
  ollamaBaseUrl = DEFAULT_OLLAMA_BASE_URL,
  fetchImpl = (...args) => globalThis.fetch(...args),
} = {}) {
  const summaryEnv = readEnvSafe(summaryEnvFile);
  const coreEnv = readEnvSafe(coreEnvFile);

  const providerOptions = collectProviderChatOptions(customProviders);
  const dailyPrimary = resolveCurrentDailyPrimary(summaryEnv.values, customProviders);
  const fallbackModel = String(summaryEnv.values.MEMORYBRIDGE_SUMMARY_MODEL || DEFAULT_FALLBACK_MODEL).trim() || DEFAULT_FALLBACK_MODEL;
  const embeddingModel = String(coreEnv.values.MEMORYBRIDGE_EMBED_MODEL || DEFAULT_EMBEDDING_MODEL).trim() || DEFAULT_EMBEDDING_MODEL;

  const [ollamaModels, totalPoints] = await Promise.all([
    fetchOllamaModels(ollamaBaseUrl, fetchImpl),
    fetchQdrantTotalPoints(qdrantUrl, fetchImpl),
  ]);
  const lastRun = readLastRunStatus(lastRunFile);

  const dailyPrimaryOptions = [
    ...providerOptions,
    ...AGY_MODEL_CHOICES,
    { value: 'local', label: '仅本地 Ollama（不走外部主模型）', kind: 'local', modelId: '' },
  ];
  if (dailyPrimary && !dailyPrimaryOptions.some((o) => o.value === dailyPrimary)) {
    dailyPrimaryOptions.unshift({ value: dailyPrimary, label: `${dailyPrimary}（当前配置）`, kind: 'custom_current', modelId: dailyPrimary });
  }

  const fallbackSet = new Set([fallbackModel, ...ollamaModels]);
  const fallbackOptions = [...fallbackSet].filter(Boolean).map((name) => ({
    value: name,
    label: `${name}（本地 Ollama）`,
  }));

  return {
    ok: true,
    configured: summaryEnv.exists,
    routing: {
      dailyPrimary,
      fallbackModel,
      embeddingModel,
    },
    options: {
      dailyPrimary: dailyPrimaryOptions,
      fallbackModel: fallbackOptions,
    },
    status: {
      lastRun,
      totalPoints,
    },
  };
}

export function saveMemoryBridgeRouting({
  dailyPrimary,
  fallbackModel,
  customProviders,
  summaryEnvFile = DEFAULT_SUMMARY_ENV_FILE,
  primaryKeyFile = DEFAULT_PRIMARY_KEY_FILE,
} = {}) {
  const summaryEnv = readEnvSafe(summaryEnvFile);
  if (!summaryEnv.exists) {
    throw httpError(404, 'MEMORYBRIDGE_ENV_MISSING', '未找到 MemoryBridge 摘要环境配置文件。');
  }

  const nextDaily = String(dailyPrimary ?? '').trim();
  const nextFallback = String(fallbackModel ?? '').trim() || DEFAULT_FALLBACK_MODEL;
  if (!/^[A-Za-z0-9._:/-]{1,120}$/.test(nextFallback)) {
    throw httpError(400, 'INVALID_FALLBACK_MODEL', '无效的本地兜底模型名称。');
  }

  const envUpdates = { MEMORYBRIDGE_SUMMARY_MODEL: nextFallback };
  const envRemovals = [];

  if (!nextDaily || nextDaily === 'local') {
    envUpdates.MEMORYBRIDGE_SUMMARY_PRIMARY_PROVIDER = '';
    envRemovals.push(
      'MEMORYBRIDGE_SUMMARY_PRIMARY_MODEL',
      'MEMORYBRIDGE_SUMMARY_PRIMARY_BASE_URL',
      'MEMORYBRIDGE_SUMMARY_PRIMARY_API_KEY_FILE',
      'MEMORYBRIDGE_SUMMARY_PRIMARY_CUSTOM_PROVIDER_ID',
    );
  } else if (nextDaily.startsWith('agy/')) {
    const modelId = nextDaily.slice(4).trim();
    if (!/^[A-Za-z0-9._:/-]{1,120}$/.test(modelId)) {
      throw httpError(400, 'INVALID_PRIMARY_MODEL', '无效的 AGY 模型名称。');
    }
    envUpdates.MEMORYBRIDGE_SUMMARY_PRIMARY_PROVIDER = 'agy';
    envUpdates.MEMORYBRIDGE_SUMMARY_PRIMARY_MODEL = modelId;
    envRemovals.push(
      'MEMORYBRIDGE_SUMMARY_PRIMARY_BASE_URL',
      'MEMORYBRIDGE_SUMMARY_PRIMARY_API_KEY_FILE',
      'MEMORYBRIDGE_SUMMARY_PRIMARY_CUSTOM_PROVIDER_ID',
    );
  } else {
    const target = customProviders && typeof customProviders.chatCompletionTarget === 'function'
      ? customProviders.chatCompletionTarget(nextDaily)
      : null;
    if (!target || !target.provider?.apiKey || !target.provider?.baseUrl) {
      throw httpError(400, 'UNAVAILABLE_PRIMARY_MODEL', '所选主模型不可用或未配置 API Key，请先在上方启用该提供商模型。');
    }
    const baseUrl = normalizeUrl(target.provider.baseUrl);
    const providerTag = httpProviderTag(baseUrl, target.provider.name || target.provider.id);
    atomicWriteFile(primaryKeyFile, `${String(target.provider.apiKey).trim()}\n`, { mode: 0o600 });
    envUpdates.MEMORYBRIDGE_SUMMARY_PRIMARY_PROVIDER = providerTag;
    envUpdates.MEMORYBRIDGE_SUMMARY_PRIMARY_MODEL = target.modelId;
    envUpdates.MEMORYBRIDGE_SUMMARY_PRIMARY_BASE_URL = baseUrl;
    envUpdates.MEMORYBRIDGE_SUMMARY_PRIMARY_API_KEY_FILE = primaryKeyFile;
    envUpdates.MEMORYBRIDGE_SUMMARY_PRIMARY_CUSTOM_PROVIDER_ID = String(target.provider.id || '');
    if (!summaryEnv.values.MEMORYBRIDGE_SUMMARY_PRIMARY_TIMEOUT) {
      envUpdates.MEMORYBRIDGE_SUMMARY_PRIMARY_TIMEOUT = '120';
    }
  }

  const nextEnvText = updateEnvText(summaryEnv.raw, envUpdates, envRemovals);
  atomicWriteFile(summaryEnvFile, nextEnvText, { mode: 0o640 });

  return { ok: true };
}

export function syncMemoryBridgePrimaryKey({
  customProviders,
  summaryEnvFile = DEFAULT_SUMMARY_ENV_FILE,
  primaryKeyFile = DEFAULT_PRIMARY_KEY_FILE,
} = {}) {
  const summaryEnv = readEnvSafe(summaryEnvFile);
  if (!summaryEnv.exists) return { synced: false, reason: 'env_missing' };
  const provider = String(summaryEnv.values.MEMORYBRIDGE_SUMMARY_PRIMARY_PROVIDER || '').trim().toLowerCase();
  if (!HTTP_PROVIDERS.has(provider)) return { synced: false, reason: 'not_http_primary' };

  const keyPath = String(summaryEnv.values.MEMORYBRIDGE_SUMMARY_PRIMARY_API_KEY_FILE || primaryKeyFile).trim();
  if (!keyPath) return { synced: false, reason: 'no_key_file' };

  const boundId = String(summaryEnv.values.MEMORYBRIDGE_SUMMARY_PRIMARY_CUSTOM_PROVIDER_ID || '').trim().toLowerCase();
  const curBase = normalizeUrl(summaryEnv.values.MEMORYBRIDGE_SUMMARY_PRIMARY_BASE_URL || '');
  const list = customProviders && typeof customProviders.listSync === 'function' ? customProviders.listSync() : [];
  let matched = boundId ? list.find((p) => p.id === boundId) : null;
  if (!matched && curBase) {
    matched = list.find((p) => normalizeUrl(p.baseUrl) === curBase) || null;
  }
  if (!matched || !matched.enabled || !matched.apiKey) {
    return { synced: false, reason: 'provider_not_found' };
  }

  const nextKey = `${String(matched.apiKey).trim()}\n`;
  let existingKey = '';
  try { existingKey = fs.readFileSync(keyPath, 'utf8'); } catch { /* ignore */ }
  let changed = false;
  if (existingKey !== nextKey) {
    atomicWriteFile(keyPath, nextKey, { mode: 0o600 });
    changed = true;
  }
  const nextBase = normalizeUrl(matched.baseUrl);
  if (nextBase && nextBase !== curBase) {
    const updatedEnv = updateEnvText(summaryEnv.raw, {
      MEMORYBRIDGE_SUMMARY_PRIMARY_BASE_URL: nextBase,
      MEMORYBRIDGE_SUMMARY_PRIMARY_CUSTOM_PROVIDER_ID: String(matched.id),
    });
    atomicWriteFile(summaryEnvFile, updatedEnv, { mode: 0o640 });
    changed = true;
  }
  return { synced: true, changed, providerId: matched.id };
}

async function pingChatCompletions({ baseUrl, apiKey = '', model, fetchImpl, timeoutMs = 15_000 }) {
  const url = `${normalizeUrl(baseUrl)}/chat/completions`;
  const headers = {
    'Content-Type': 'application/json',
    ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
  };
  const send = async (withEffort) => {
    const body = {
      model,
      messages: [{ role: 'user', content: 'Reply OK' }],
      temperature: 0,
      max_tokens: 16,
      ...(withEffort ? { reasoning_effort: 'none' } : {}),
    };
    const t0 = Date.now();
    const res = await fetchImpl(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const latencyMs = Date.now() - t0;
    return { res, latencyMs };
  };

  let { res, latencyMs } = await send(true);
  if ((res.status === 400 || res.status === 422)) {
    ({ res, latencyMs } = await send(false));
  }
  if (!res.ok) {
    let detail = `HTTP ${res.status}`;
    try {
      const errBody = await res.json();
      const msg = errBody?.error?.message || errBody?.error || '';
      if (msg) detail = `HTTP ${res.status}: ${String(msg).slice(0, 120)}`;
    } catch { /* ignore */ }
    return { ok: false, latencyMs, model, detail };
  }
  let text = '';
  try {
    const data = await res.json();
    const content = data?.choices?.[0]?.message?.content;
    text = typeof content === 'string' ? content.trim() : '';
  } catch {
    return { ok: false, latencyMs, model, detail: '响应不是有效 JSON' };
  }
  if (!text) return { ok: false, latencyMs, model, detail: '模型返回空内容' };
  return { ok: true, latencyMs, model, detail: '连通正常' };
}

export async function testMemoryBridgeRoute({
  dailyPrimary = '',
  fallbackModel = DEFAULT_FALLBACK_MODEL,
  customProviders,
  ollamaBaseUrl = DEFAULT_OLLAMA_BASE_URL,
  agyBin = DEFAULT_AGY_BIN,
  fetchImpl = (...args) => globalThis.fetch(...args),
} = {}) {
  const checks = [];
  const testedKeys = new Set();

  const runTarget = async (roleLabel, value) => {
    const clean = String(value || '').trim();
    if (!clean) return;
    if (testedKeys.has(clean)) return;
    testedKeys.add(clean);

    if (clean === 'local') {
      const res = await pingChatCompletions({
        baseUrl: `${normalizeUrl(ollamaBaseUrl)}/v1`,
        model: String(fallbackModel || DEFAULT_FALLBACK_MODEL).trim(),
        fetchImpl,
        timeoutMs: 25_000,
      });
      checks.push({ role: roleLabel, target: 'local', ...res });
      return;
    }

    if (clean.startsWith('agy/')) {
      const modelId = clean.slice(4).trim();
      let ready = false;
      try {
        fs.accessSync(agyBin, fs.constants.X_OK);
        ready = true;
      } catch {
        ready = false;
      }
      checks.push({
        role: roleLabel,
        target: clean,
        ok: ready,
        latencyMs: 0,
        model: clean,
        detail: ready ? 'AGY CLI 可用（未消耗配额）' : `未检测到可执行文件 ${agyBin}`,
      });
      return;
    }

    const target = customProviders && typeof customProviders.chatCompletionTarget === 'function'
      ? customProviders.chatCompletionTarget(clean)
      : null;
    if (!target || !target.provider?.baseUrl || !target.provider?.apiKey) {
      checks.push({
        role: roleLabel,
        target: clean,
        ok: false,
        latencyMs: 0,
        model: clean,
        detail: '未找到可用提供商或缺少 API Key',
      });
      return;
    }
    const res = await pingChatCompletions({
      baseUrl: target.provider.baseUrl,
      apiKey: target.provider.apiKey,
      model: target.modelId,
      fetchImpl,
      timeoutMs: 15_000,
    });
    checks.push({
      role: roleLabel,
      target: clean,
      providerName: target.provider.name || target.provider.id,
      ...res,
    });
  };

  try {
    await runTarget('每日写入', dailyPrimary || 'local');
  } catch (err) {
    checks.push({
      role: '连通性测试',
      target: dailyPrimary || 'local',
      ok: false,
      latencyMs: 0,
      model: dailyPrimary || fallbackModel,
      detail: String(err?.message || err || '请求失败').slice(0, 140),
    });
  }

  return {
    ok: checks.length > 0 && checks.every((c) => c.ok),
    checks,
  };
}

export { parseCustomModel };
