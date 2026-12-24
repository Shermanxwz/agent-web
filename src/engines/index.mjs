// Barrel export and platform factory for the pluggable EngineRegistry.
// Adding a future engine (such as Claude Code via @anthropic-ai/claude-agent-sdk
// or Grok Build via ACP) only requires creating one adapter module in src/engines/
// and registering it here.

export {
  ENGINE_KINDS,
  ENGINE_HEALTH_STATES,
  DEFAULT_ENGINE_CAPABILITIES,
  normalizeEngineHealth,
  validateEngineAdapter,
} from './contract.mjs';

export {
  AGY_MODELS,
  COMPANION_ENGINES,
  COMPANION_MODELS,
  isCompanionEngine,
  isCompanionModel,
  DEFAULT_REASONING_EFFORTS,
  buildModelEntry,
  isExternalModel,
  parseExternalModel,
  engineIdForModel,
} from './catalog.mjs';

export { EngineRegistry } from './registry.mjs';
export { createCodexEngine } from './codex-engine.mjs';
export { createAgyEngine } from './agy-engine.mjs';
export { createDshEngine } from './dsh-engine.mjs';
export { createCustomEngine } from './custom-engine.mjs';
export { createCompanionEngine } from './companion-engine.mjs';

import { EngineRegistry } from './registry.mjs';
import { createCodexEngine } from './codex-engine.mjs';
import { createAgyEngine } from './agy-engine.mjs';
import { createDshEngine } from './dsh-engine.mjs';
import { createCustomEngine } from './custom-engine.mjs';
import { createCompanionEngine } from './companion-engine.mjs';

/**
 * Create and populate the default multi-engine platform registry.
 */
export function createPlatformEngineRegistry({
  externalBridge,
  codex = {},
} = {}) {
  const registry = new EngineRegistry();
  registry.register(createCodexEngine(codex));
  if (externalBridge) {
    registry.register(createAgyEngine({ externalBridge }));
    registry.register(createDshEngine({ externalBridge }));
    registry.register(createCustomEngine({ externalBridge }));
    registry.register(createCompanionEngine({ companion: 'dots', externalBridge }));
    registry.register(createCompanionEngine({ companion: 'muse', externalBridge }));
    registry.register(createCompanionEngine({ companion: 'gemini', externalBridge }));
  }
  return registry;
}
