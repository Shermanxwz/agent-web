// Self-service Custom Provider engine adapter (OpenAI/Anthropic-compatible APIs via DSH).

import { isCustomModel } from '../custom-providers.mjs';
import { parseExternalModel } from './catalog.mjs';

export function createCustomEngine({ externalBridge }) {
  return {
    id: 'custom',
    label: 'Custom Providers',
    kind: 'external-api',
    optional: true,
    priority: 50,
    capabilities: {
      planMode: true,
      review: false,
      steer: false,
      compaction: true,
      attachments: true,
      mcpShared: true,
      realtimeVoice: false,
    },

    supportsModel(modelId) {
      return isCustomModel(String(modelId || '').trim());
    },

    parseModel(modelId) {
      const parsed = parseExternalModel(modelId);
      return parsed?.platform === 'custom' ? parsed : null;
    },

    getHealth() {
      const enabled = externalBridge.isEnabled();
      const binaries = externalBridge.resolveBinaries();
      const providers = externalBridge.customProviders?.listPublic?.() || [];
      const activeProviders = providers.filter((p) => p && p.enabled !== false && p.hasApiKey && !p.unavailable && p.preset !== 'deepseek');
      const installed = Boolean(binaries.dshBin);
      const available = enabled && installed && activeProviders.length > 0;
      return {
        enabled,
        available,
        authenticated: available,
        requiresAuth: false,
        status: !enabled ? 'disabled' : (available ? 'ready' : 'unavailable'),
        ...(!available && enabled
          ? { reason: !installed ? 'DSH runtime required for custom providers' : 'No enabled custom providers configured' }
          : {}),
      };
    },
  };
}
