// Embedded companion adapters for Dots, Muse and Gemini tasks.

import { parseExternalModel } from './catalog.mjs';

const COMPANION_META = {
  dots: { label: 'OpenAI Dots', priority: 60 },
  muse: { label: 'Meta Muse', priority: 61 },
  gemini: { label: 'Google Gemini', priority: 62 },
};

export function createCompanionEngine({ companion, externalBridge }) {
  const id = String(companion || '').trim().toLowerCase();
  const meta = COMPANION_META[id];
  if (!meta) throw new Error(`Unsupported companion engine: ${companion}`);

  return {
    id,
    label: meta.label,
    kind: 'external-api',
    optional: true,
    priority: meta.priority,
    capabilities: {
      planMode: false,
      review: false,
      steer: false,
      compaction: true,
      attachments: true,
      mcpShared: true,
      realtimeVoice: false,
    },

    supportsModel(modelId) {
      return String(modelId || '').trim().toLowerCase().startsWith(`${id}/`);
    },

    parseModel(modelId) {
      const parsed = parseExternalModel(modelId);
      return parsed?.platform === 'companion' && parsed?.engine === id ? parsed : null;
    },

    getHealth() {
      if (typeof externalBridge?.getCompanionHealth === 'function') {
        return externalBridge.getCompanionHealth(id);
      }
      return { enabled: false, available: false, authenticated: false };
    },

  };
}
