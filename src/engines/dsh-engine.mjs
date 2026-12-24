// DeepSeek Harness (DSH) CLI engine adapter.

import { parseExternalModel } from './catalog.mjs';

export function createDshEngine({ externalBridge }) {
  return {
    id: 'dsh',
    label: 'DeepSeek Harness',
    kind: 'external-cli',
    optional: true,
    priority: 40,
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
      return String(modelId || '').trim().startsWith('dsh/');
    },

    parseModel(modelId) {
      const parsed = parseExternalModel(modelId);
      return parsed?.platform === 'dsh' ? parsed : null;
    },

    getHealth() {
      const enabled = externalBridge.isEnabled() && externalBridge.env?.CWEB_DSH_BIN !== '';
      const binaries = externalBridge.resolveBinaries();
      const installed = Boolean(binaries.dshBin);
      const authenticated = enabled && installed && externalBridge.isDshAuthenticated();
      return {
        enabled,
        available: enabled && installed,
        authenticated,
        ...(binaries.dshBin ? { binary: binaries.dshBin } : {}),
        ...(!installed && enabled ? { reason: 'DeepSeek Harness CLI (dsh) not installed' } : {}),
      };
    },

    getRuntimeDetailSpec() {
      const binaries = externalBridge.resolveBinaries();
      return {
        id: 'dsh',
        binary: binaries.dshBin,
        disabled: !externalBridge.isEnabled() || externalBridge.env?.CWEB_DSH_BIN === '',
      };
    },
  };
}
