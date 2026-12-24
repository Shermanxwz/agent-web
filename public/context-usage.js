// Shared by the gateway and the composer. A topic can be handed off across
// engines, while each measurement belongs to the engine that produced it.
function modelRoute(model) {
  const id = String(model || '').trim();
  if (!id) return '';
  return id.includes('/') ? id.split('/', 1)[0].toLowerCase() : 'codex';
}

function measurementRoute(usage, hint = '') {
  if (!usage || typeof usage !== 'object' || usage.estimated) return '';
  const declared = String(usage.engine || '').trim().toLowerCase();
  const model = String(usage.reportedModel || usage.model || '').trim();
  const route = modelRoute(model);
  // Legacy native notifications have neither an engine nor a model. Never
  // attribute one to the currently selected provider when it arrives late.
  const key = declared || route || hint || 'codex';
  if ((hint && hint !== key) || (route && route !== key)) return '';
  if (usage.cleared) return key;
  if (key !== 'codex' && !model) return '';
  const input = usage.last?.inputTokens;
  const limit = Number(usage.modelContextWindow);
  if (input == null || input === '' || !Number.isFinite(Number(input)) || Number(input) < 0) return '';
  if (usage.nativeUsage && (key === 'dsh' || key === 'custom')) return key;
  return Number.isFinite(limit) && limit > 0 ? key : '';
}

// Accept a single protocol notification or an engine-indexed cache. Keep
// compaction markers so older thread snapshots cannot undo a clear.
export function indexContextUsage(source) {
  const results = Object.create(null);
  if (!source || typeof source !== 'object') return results;
  const single = Object.hasOwn(source, 'last') || Object.hasOwn(source, 'modelContextWindow') || source.cleared;
  for (const [hint, usage] of single ? [['', source]] : Object.entries(source)) {
    const key = measurementRoute(usage, hint);
    if (key) results[key] = usage;
  }
  return results;
}

export function contextUsageForModel(bucket, model) {
  const selected = String(model || '').trim();
  const route = modelRoute(selected);
  if (!route || !bucket || !Object.hasOwn(bucket, route)) return null;
  const usage = bucket[route];
  if (usage?.cleared || measurementRoute(usage, route) !== route) return null;
  const measured = String(usage.reportedModel || usage.model || '').trim();
  if (measured && measured !== selected) return null;
  return usage;
}

export function threadContextUsage(thread, cached) {
  const bucket = indexContextUsage(cached);
  Object.assign(bucket, indexContextUsage(thread.tokenUsage));
  // Older gateways returned individual fields such as agyTokenUsage.
  for (const [field, usage] of Object.entries(thread)) {
    if (!field.endsWith('TokenUsage')) continue;
    const key = field.slice(0, -'TokenUsage'.length);
    if (key && measurementRoute(usage, key) === key) bucket[key] = usage;
  }
  return Object.assign(bucket, indexContextUsage(thread.tokenUsageByEngine));
}

export function applyThreadContextUsage(thread, cached) {
  const bucket = threadContextUsage(thread, cached);
  // The live native stream and compaction events supersede persisted history.
  for (const [key, usage] of Object.entries(indexContextUsage(cached))) {
    if (key === 'codex' || usage.cleared) bucket[key] = usage;
  }
  if (Object.keys(bucket).length) thread.tokenUsageByEngine = bucket;
  else delete thread.tokenUsageByEngine;
  const selected = contextUsageForModel(bucket, thread.model);
  if (selected) thread.tokenUsage = selected;
  else delete thread.tokenUsage;
}
