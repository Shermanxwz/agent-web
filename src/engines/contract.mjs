// Standard Engine Adapter contract for the neutral multi-engine Agent platform.
// Every built-in or future engine (Codex, Antigravity, DeepSeek
// Harness, Custom Providers, or future plugins like Claude Code /
// Grok Build) registers behind this interface so the gateway core remains
// engine-agnostic and resilient when any optional engine is absent or disabled.

export const ENGINE_KINDS = Object.freeze(['native-rpc', 'external-cli', 'external-api']);

export const ENGINE_HEALTH_STATES = Object.freeze([
  'ready',
  'degraded',
  'unauthenticated',
  'disabled',
  'unavailable',
]);

export const DEFAULT_ENGINE_CAPABILITIES = Object.freeze({
  planMode: false,
  review: false,
  steer: false,
  compaction: true,
  attachments: true,
  mcpShared: true,
  realtimeVoice: false,
});

const ENGINE_ID_RE = /^[a-z][a-z0-9_-]{0,31}$/;

/**
 * Normalize a raw engine health report into a strict, UI-safe shape.
 * @param {string} id
 * @param {Record<string, unknown>} raw
 */
export function normalizeEngineHealth(id, raw = {}) {
  const enabled = raw.enabled !== false;
  const available = enabled && Boolean(raw.available);
  const authenticated = available && Boolean(raw.authenticated);
  const optional = raw.optional !== false;
  let status = typeof raw.status === 'string' && ENGINE_HEALTH_STATES.includes(raw.status)
    ? raw.status
    : null;
  if (!status) {
    if (!enabled) status = 'disabled';
    else if (!available) status = 'unavailable';
    else if (raw.error) status = 'degraded';
    else if (!authenticated && raw.requiresAuth !== false) status = 'unauthenticated';
    else status = 'ready';
  }
  return {
    id: String(id || raw.id || ''),
    label: String(raw.label || id || ''),
    kind: ENGINE_KINDS.includes(raw.kind) ? raw.kind : 'external-cli',
    optional,
    enabled,
    available,
    authenticated,
    status,
    ...(raw.version ? { version: String(raw.version) } : {}),
    ...(raw.reason ? { reason: String(raw.reason) } : {}),
    ...(raw.error ? { error: String(raw.error) } : {}),
    ...(raw.binary ? { binary: String(raw.binary) } : {}),
  };
}

/**
 * Validate a plugin engine adapter before registering it in EngineRegistry.
 * Throws a descriptive Error if required fields or methods are missing.
 * @param {Record<string, any>} adapter
 */
export function validateEngineAdapter(adapter) {
  if (!adapter || typeof adapter !== 'object' || Array.isArray(adapter)) {
    throw new TypeError('Engine adapter must be an object');
  }
  const id = String(adapter.id || '').trim();
  if (!ENGINE_ID_RE.test(id)) {
    throw new TypeError(`Invalid engine adapter id: ${JSON.stringify(adapter.id)}`);
  }
  if (typeof adapter.label !== 'string' || !adapter.label.trim()) {
    throw new TypeError(`Engine adapter "${id}" must define a non-empty label`);
  }
  if (!ENGINE_KINDS.includes(adapter.kind)) {
    throw new TypeError(`Engine adapter "${id}" has unsupported kind: ${JSON.stringify(adapter.kind)}`);
  }
  for (const fn of ['supportsModel', 'parseModel', 'getHealth']) {
    if (typeof adapter[fn] !== 'function') {
      throw new TypeError(`Engine adapter "${id}" must implement ${fn}()`);
    }
  }
  const caps = {
    ...DEFAULT_ENGINE_CAPABILITIES,
    ...(adapter.capabilities && typeof adapter.capabilities === 'object' ? adapter.capabilities : {}),
  };
  return Object.freeze({
    ...adapter,
    id,
    label: adapter.label.trim(),
    optional: adapter.optional !== false,
    priority: Number.isFinite(Number(adapter.priority)) ? Number(adapter.priority) : 100,
    capabilities: Object.freeze(caps),
  });
}
