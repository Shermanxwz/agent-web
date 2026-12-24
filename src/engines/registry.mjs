// Pluggable EngineRegistry for the neutral multi-engine Agent platform.
// Manages engine adapters, model routing, merged model discovery, per-engine
// health reporting, runtime binary descriptors, and auth action dispatch.

import { normalizeEngineHealth, validateEngineAdapter } from './contract.mjs';

export class EngineRegistry {
  constructor() {
    /** @type {Map<string, ReturnType<typeof validateEngineAdapter>>} */
    this.adapters = new Map();
  }

  /**
   * Register or replace an engine adapter.
   * @param {Record<string, any>} adapter
   */
  register(adapter) {
    const validated = validateEngineAdapter(adapter);
    this.adapters.set(validated.id, validated);
    return validated;
  }

  /**
   * Remove a registered engine adapter by id.
   * @param {string} id
   */
  unregister(id) {
    return this.adapters.delete(String(id || '').trim());
  }

  /** @param {string} id */
  get(id) {
    return this.adapters.get(String(id || '').trim()) || null;
  }

  /** Return all registered adapters sorted by priority (ascending), then id. */
  list() {
    return [...this.adapters.values()].sort((a, b) => (a.priority - b.priority) || a.id.localeCompare(b.id));
  }

  /** Return all registered adapter ids in priority order. */
  ids() {
    return this.list().map((adapter) => adapter.id);
  }

  /**
   * Resolve the engine adapter responsible for a model identifier.
   * Checks explicit non-fallback adapters first, then falls back to the native
   * Codex adapter when registered and claiming the model.
   * @param {string} modelId
   */
  resolveForModel(modelId) {
    const value = String(modelId || '').trim();
    if (!value) return null;
    const adapters = this.list();
    for (const adapter of adapters) {
      if (adapter.kind === 'native-rpc') continue;
      if (adapter.supportsModel(value)) return adapter;
    }
    for (const adapter of adapters) {
      if (adapter.kind !== 'native-rpc') continue;
      if (adapter.supportsModel(value)) return adapter;
    }
    return null;
  }

  /**
   * Parse a model id through its owning engine adapter.
   * @param {string} modelId
   */
  parseModel(modelId) {
    const adapter = this.resolveForModel(modelId);
    return adapter ? adapter.parseModel(String(modelId || '').trim()) : null;
  }

  /**
   * True when `modelId` belongs to any registered non-native-Codex engine.
   * @param {string} modelId
   */
  isExternalModel(modelId) {
    const adapter = this.resolveForModel(modelId);
    return Boolean(adapter && adapter.kind !== 'native-rpc');
  }

  /**
   * True when `modelId` belongs to the native Codex engine (or has no prefix
   * claimed by an external adapter).
   * @param {string} modelId
   */
  isNativeCodexModel(modelId) {
    const value = String(modelId || '').trim();
    if (!value) return false;
    const adapter = this.resolveForModel(value);
    return Boolean(adapter && adapter.kind === 'native-rpc');
  }

  /**
   * Collect deduplicated models across registered engines.
   * @param {{ nativeModels?: any[], includeNative?: boolean, includeExternal?: boolean }} [options]
   */
  async listModels({ nativeModels = [], includeNative = true, includeExternal = true } = {}) {
    const merged = [];
    const seen = new Set();
    const pushAll = (items) => {
      if (!Array.isArray(items)) return;
      for (const item of items) {
        if (!item || typeof item !== 'object') continue;
        const key = String(item.model || item.id || '').trim();
        if (!key || seen.has(key)) continue;
        seen.add(key);
        merged.push(item);
      }
    };
    if (includeNative) pushAll(nativeModels);
    if (includeExternal) {
      for (const adapter of this.list()) {
        if (adapter.kind === 'native-rpc') continue;
        if (typeof adapter.listModelsAsync === 'function') {
          pushAll(await adapter.listModelsAsync());
        } else if (typeof adapter.listModels === 'function') {
          pushAll(adapter.listModels());
        }
      }
    }
    return merged;
  }

  /**
   * Return normalized health snapshot for every registered engine.
   */
  healthByEngine() {
    const out = {};
    for (const adapter of this.list()) {
      const raw = adapter.getHealth() || {};
      out[adapter.id] = normalizeEngineHealth(adapter.id, {
        label: adapter.label,
        kind: adapter.kind,
        optional: adapter.optional,
        ...raw,
      });
    }
    return out;
  }

  /**
   * Compute overall multi-engine platform status.
   * The platform is `'ready'` whenever at least one engine is ready or
   * available (for example, when Codex is intentionally disabled via
   * `CWEB_DISABLE_CODEX=1` while Antigravity/DSH/Custom are active).
   * If Codex IS enabled and expected to run, a fatal Codex startup error still
   * surfaces cleanly in `codexError` while keeping neutral availability honest.
   */
  platformHealth() {
    const engines = this.healthByEngine();
    const list = Object.values(engines);
    const codex = engines.codex || null;
    const readyEngines = list.filter((e) => e.status === 'ready').map((e) => e.id);
    const availableEngines = list.filter((e) => e.available).map((e) => e.id);
    const externalAvailable = list.filter((e) => e.kind !== 'native-rpc' && e.available).map((e) => e.id);
    const codexEnabled = Boolean(codex?.enabled);
    const codexAvailable = Boolean(codex?.available && codex?.status !== 'degraded');

    let status = 'ready';
    if (codexEnabled && codex?.status === 'degraded' && externalAvailable.length === 0) {
      status = 'degraded';
    } else if (codexEnabled && codex?.status === 'degraded') {
      // Preserve legacy degraded indicator when Codex is explicitly enabled and broken,
      // while reporting readyEngines so the UI knows external engines still work.
      status = 'degraded';
    } else if (!availableEngines.length) {
      status = 'degraded';
    }

    const mode = codexEnabled && codex?.available ? 'multi-engine' : 'neutral-only';
    return {
      status,
      mode,
      neutralThreads: true,
      codexEnabled,
      codexAvailable,
      codexStatus: codex?.status || 'disabled',
      readyEngines,
      availableEngines,
      externalAvailable,
      engines,
    };
  }

  /**
   * Build the engine binary list for `/api/runtime-details`.
   */
  runtimeDetailSpecs() {
    const specs = [];
    for (const adapter of this.list()) {
      if (typeof adapter.getRuntimeDetailSpec !== 'function') continue;
      const spec = adapter.getRuntimeDetailSpec();
      if (spec) specs.push(spec);
    }
    return specs;
  }

  /**
   * Dispatch an auth action (`codex-login`, `agy-login`, etc.)
   * to the adapter declaring ownership of that action.
   * @param {string} action
   * @param {Record<string, any>} body
   * @param {Record<string, any>} ctx
   */
  async dispatchAuthAction(action, body, ctx = {}) {
    const act = String(action || '').trim();
    if (!act) return { handled: false };
    for (const adapter of this.list()) {
      if (typeof adapter.handlesAuthAction === 'function' && adapter.handlesAuthAction(act)) {
        const result = await adapter.handleAuthAction(act, body, ctx);
        return { handled: true, engineId: adapter.id, result };
      }
    }
    return { handled: false };
  }

  /**
   * Choose the best available fallback model when no explicit default is usable
   * (e.g. when Codex is disabled and the saved default was a native GPT model).
   * @param {{ models: any[], preferred?: string }} options
   */
  pickFallbackModel({ models = [], preferred = '' } = {}) {
    const list = Array.isArray(models) ? models : [];
    if (!list.length) return '';
    const pref = String(preferred || '').trim();
    if (pref && list.some((m) => String(m?.model || m?.id || '') === pref)) {
      const owner = this.resolveForModel(pref);
      if (!owner || owner.getHealth().available) return pref;
    }
    const health = this.healthByEngine();
    // Prefer an authenticated, available engine model first.
    const scored = list.map((m, idx) => {
      const id = String(m?.model || m?.id || '').trim();
      const owner = this.resolveForModel(id);
      const h = owner ? health[owner.id] : null;
      let score = 0;
      if (h?.status === 'ready') score += 100;
      else if (h?.available) score += 50;
      if (/^agy\/.*orchestrator/i.test(id)) score -= 20;
      if (m?.isDefault) score += 15;
      return { id, score, idx };
    }).filter((x) => x.id);
    scored.sort((a, b) => (b.score - a.score) || (a.idx - b.idx));
    return scored[0]?.id || '';
  }
}
