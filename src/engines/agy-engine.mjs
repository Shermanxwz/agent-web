// Google Antigravity CLI / ACP engine adapter.

import { parseExternalModel } from './catalog.mjs';

export function createAgyEngine({ externalBridge }) {
  return {
    id: 'agy',
    label: 'Google Antigravity',
    kind: 'external-cli',
    optional: true,
    priority: 20,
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
      return String(modelId || '').trim().startsWith('agy/');
    },

    parseModel(modelId) {
      const parsed = parseExternalModel(modelId);
      return parsed?.engine === 'agy' ? parsed : null;
    },

    getHealth() {
      const enabled = externalBridge.isEnabled() && externalBridge.env?.CWEB_AGY_BIN !== '';
      const binaries = externalBridge.resolveBinaries();
      const installed = Boolean(binaries.agyBin);
      const authenticated = enabled && installed && externalBridge.isAgyAuthenticated();
      return {
        enabled,
        available: enabled && installed,
        authenticated,
        ...(binaries.agyBin ? { binary: binaries.agyBin } : {}),
        ...(!installed && enabled ? { reason: 'Antigravity CLI (agy) not installed' } : {}),
      };
    },

    getRuntimeDetailSpec() {
      const binaries = externalBridge.resolveBinaries();
      return {
        id: 'agy',
        binary: binaries.agyBin,
        disabled: !externalBridge.isEnabled() || externalBridge.env?.CWEB_AGY_BIN === '',
      };
    },

    handlesAuthAction(action) {
      return action === 'agy-login' || action === 'agy-submit-code' || action === 'agy-logout';
    },

    async handleAuthAction(action, body = {}, ctx = {}) {
      if (action === 'agy-login') {
        return externalBridge.startAgyOAuthLogin({ cwd: ctx.workspace });
      }
      if (action === 'agy-submit-code') {
        return externalBridge.submitAgyOAuthCode({ code: body.code, cwd: ctx.workspace });
      }
      if (action === 'agy-logout') {
        return externalBridge.logoutExternalEngine({ engine: 'agy' });
      }
      return { ok: false, error: `Unsupported AGY auth action: ${action}` };
    },
  };
}
