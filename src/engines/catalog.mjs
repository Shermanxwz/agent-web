// Shared built-in model catalogs and engine-routing predicates.
// Extracted from external-agent-bridge.mjs so engine adapters, server routing,
// and external bridge share one authoritative catalog without circular imports.

import { isCustomModel, parseCustomModel } from '../custom-providers.mjs';

export const AGY_MODELS = Object.freeze([
  {
    id: 'agy/gemini-4-neon',
    model: 'agy/gemini-4-neon',
    displayName: 'Gemini 4 Neon (Antigravity)',
    description: 'Google Antigravity CLI — Gemini 4 Neon',
    inputModalities: ['text', 'image'],
    supportedReasoningEfforts: ['low', 'medium', 'high', 'xhigh'].map((e) => ({ reasoningEffort: e, description: `${e} reasoning effort` })),
    defaultReasoningEffort: 'high',
  },
  {
    id: 'agy/gemini-4-carbon',
    model: 'agy/gemini-4-carbon',
    displayName: 'Gemini 4 Carbon (Antigravity)',
    description: 'Google Antigravity CLI — Gemini 4 Carbon',
    inputModalities: ['text', 'image'],
  },
  {
    id: 'agy/gemini-4-argon',
    model: 'agy/gemini-4-argon',
    displayName: 'Gemini 4 Argon (Antigravity)',
    description: 'Google Antigravity CLI — Gemini 4 Argon',
    inputModalities: ['text', 'image'],
  },
  {
    id: 'agy/gemini-4-hydrogen',
    model: 'agy/gemini-4-hydrogen',
    displayName: 'Gemini 4 Hydrogen (Antigravity)',
    description: 'Google Antigravity CLI — Gemini 4 Hydrogen',
    inputModalities: ['text', 'image'],
    supportedReasoningEfforts: ['low', 'medium', 'high', 'xhigh'].map((e) => ({ reasoningEffort: e, description: `${e} reasoning effort` })),
    defaultReasoningEffort: 'high',
  },
  {
    id: 'agy/gemini-pro-orchestrator-neon',
    model: 'agy/gemini-pro-orchestrator-neon',
    displayName: 'Orchestrator (Neon) (Antigravity)',
    description: 'Google Antigravity CLI — Orchestrator (Neon)',
    inputModalities: ['text', 'image'],
    supportedReasoningEfforts: [],
    defaultReasoningEffort: null,
  },
  {
    id: 'agy/gemini-pro-orchestrator',
    model: 'agy/gemini-pro-orchestrator',
    displayName: 'Orchestrator (Carbon) (Antigravity)',
    description: 'Google Antigravity CLI — Orchestrator (Carbon)',
    inputModalities: ['text', 'image'],
    supportedReasoningEfforts: [],
    defaultReasoningEffort: null,
  },
  {
    id: 'agy/gemini-pro-orchestrator-argon',
    model: 'agy/gemini-pro-orchestrator-argon',
    displayName: 'Orchestrator (Argon) (Antigravity)',
    description: 'Google Antigravity CLI — Orchestrator (Argon)',
    inputModalities: ['text', 'image'],
    supportedReasoningEfforts: [],
    defaultReasoningEffort: null,
  },
  {
    id: 'agy/gemini-3.8-flash',
    model: 'agy/gemini-3.8-flash',
    displayName: 'Gemini 3.8 Flash (Antigravity)',
    description: 'Google Antigravity CLI — Gemini 3.8 Flash',
    inputModalities: ['text', 'image'],
  },
  {
    id: 'agy/claude-sonnet-5-5',
    model: 'agy/claude-sonnet-5-5',
    displayName: 'Claude Sonnet 5.5 (Antigravity)',
    description: 'Google Antigravity CLI — Claude Sonnet 5.5',
    inputModalities: ['text', 'image'],
  },
  {
    id: 'agy/claude-opus-5-5',
    model: 'agy/claude-opus-5-5',
    displayName: 'Claude Opus 5.5 (Antigravity)',
    description: 'Google Antigravity CLI — Claude Opus 5.5',
    inputModalities: ['text', 'image'],
  },
  {
    id: 'agy/gpt-oss-120b',
    model: 'agy/gpt-oss-120b',
    displayName: 'GPT-OSS 120B (Antigravity)',
    description: 'Google Antigravity CLI — GPT-OSS 120B',
    inputModalities: ['text'],
    supportedReasoningEfforts: [
      { reasoningEffort: 'medium', description: 'Medium reasoning effort' },
    ],
    defaultReasoningEffort: 'medium',
  },
]);

export const DEFAULT_REASONING_EFFORTS = Object.freeze([
  { reasoningEffort: 'low', description: 'Low reasoning effort' },
  { reasoningEffort: 'medium', description: 'Medium reasoning effort' },
  { reasoningEffort: 'high', description: 'High reasoning effort' },
]);

export function buildModelEntry(spec, authenticated = true) {
  let displayName = spec.displayName;
  if (!authenticated) {
    if (displayName.endsWith(')')) {
      displayName = `${displayName.slice(0, -1)} · 未登录)`;
    } else {
      displayName = `${displayName} · 未登录`;
    }
  }
  return {
    id: spec.id,
    model: spec.model,
    upgrade: null,
    upgradeInfo: null,
    availabilityNux: null,
    displayName,
    description: spec.description,
    modelSpecialty: null,
    hidden: false,
    supportedReasoningEfforts: Array.isArray(spec.supportedReasoningEfforts) ? spec.supportedReasoningEfforts : DEFAULT_REASONING_EFFORTS,
    defaultReasoningEffort: spec.defaultReasoningEffort !== undefined ? spec.defaultReasoningEffort : 'high',
    inputModalities: spec.inputModalities || ['text'],
    contextWindow: spec.contextWindow ?? null,
    ...(spec.maxOutputTokens ? { maxOutputTokens: spec.maxOutputTokens } : {}),
    supportsPersonality: false,
    multiAgentVersion: null,
    additionalSpeedTiers: [],
    serviceTiers: [],
    defaultServiceTier: null,
    availableAccessPrograms: null,
    isDefault: false,
  };
}

export const COMPANION_ENGINES = Object.freeze(['dots', 'muse', 'gemini']);

export const COMPANION_MODELS = Object.freeze([
  {
    id: 'dots/openai-dot',
    model: 'dots/openai-dot',
    displayName: 'Dots (OpenAI 伴侣)',
    description: 'OpenAI Dots 伴侣通道 · 跨会话接力（独立会话线程）',
    inputModalities: ['text', 'image'],
    supportedReasoningEfforts: [],
    defaultReasoningEffort: null,
    contextWindow: null,
    companion: 'dots',
  },
  {
    id: 'muse/meta-muse',
    model: 'muse/meta-muse',
    displayName: 'Muse (Meta 伴侣)',
    description: 'Meta Muse 伴侣通道 · 跨会话接力（独立会话线程）',
    inputModalities: ['text', 'image'],
    supportedReasoningEfforts: [],
    defaultReasoningEffort: null,
    contextWindow: null,
    companion: 'muse',
  },
  {
    id: 'gemini/google-gemini',
    model: 'gemini/google-gemini',
    displayName: 'Gemini (Google 伴侣)',
    description: 'Google Gemini 伴侣通道 · 跨会话接力（独立会话线程，支持热态直连与冷却桥接）',
    inputModalities: ['text', 'image'],
    supportedReasoningEfforts: [],
    defaultReasoningEffort: null,
    contextWindow: null,
    companion: 'gemini',
  },
]);

export function isCompanionEngine(engine) {
  return COMPANION_ENGINES.includes(String(engine || '').trim().toLowerCase());
}

export function isCompanionModel(model) {
  return /^(dots|muse|gemini)\//i.test(String(model || '').trim());
}

export function isExternalModel(model) {
  const value = String(model || '').trim();
  return value.startsWith('agy/') || value.startsWith('dsh/') || isCustomModel(value) || isCompanionModel(value);
}

export function parseExternalModel(model) {
  const value = String(model || '').trim();
  if (value.startsWith('agy/')) {
    const raw = value.slice(4)
      .replace(/^claude-sonnet-5\.5$/i, 'claude-sonnet-5-5')
      .replace(/^claude-opus-5\.5$/i, 'claude-opus-5-5');
    return { engine: 'agy', platform: 'agy', rawModel: raw, fullModel: value };
  }
  if (value.startsWith('dsh/')) {
    return {
      engine: 'dsh',
      platform: 'dsh',
      rawModel: value.slice(4),
      fullModel: value,
    };
  }
  const custom = parseCustomModel(value);
  if (custom) {
    // The stored account and model determine the native protocol at launch.
    return {
      engine: 'dsh',
      platform: 'custom',
      rawModel: custom.modelId,
      fullModel: value,
      providerId: custom.providerId,
      modelId: custom.modelId,
    };
  }
  const compMatch = value.match(/^(dots|muse|gemini)\/(.+)$/i);
  if (compMatch) {
    const companion = compMatch[1].toLowerCase();
    return {
      engine: companion,
      platform: 'companion',
      companion,
      rawModel: compMatch[2],
      fullModel: value,
    };
  }
  return null;
}

export function engineIdForModel(model) {
  const value = String(model || '').trim();
  if (!value) return '';
  const parsed = parseExternalModel(value);
  if (parsed) return parsed.platform === 'companion' ? parsed.engine : (parsed.platform || parsed.engine || '');
  return 'codex';
}
