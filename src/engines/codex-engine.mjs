// Optional OpenAI Codex engine adapter.
// Wraps the native Codex App Server client and OfficialSchemaRegistry as an
// equal, pluggable engine inside EngineRegistry. When CWEB_DISABLE_CODEX=1 or
// the Codex binary is unavailable, this adapter cleanly reports disabled or
// unavailable status without preventing the rest of the platform from booting.

import { isExternalModel } from './catalog.mjs';

export function createCodexEngine({
  getCodexClient,
  isEnabled = () => true,
  isAvailable = () => true,
  getFatalError = () => null,
  getBinary = () => 'codex',
  getVersion = () => null,
} = {}) {
  const client = () => (typeof getCodexClient === 'function' ? getCodexClient() : null);

  return {
    id: 'codex',
    label: 'OpenAI Codex',
    kind: 'native-rpc',
    optional: true,
    priority: 10,
    capabilities: {
      planMode: true,
      review: true,
      steer: true,
      compaction: true,
      attachments: true,
      mcpShared: true,
      realtimeVoice: true,
    },

    supportsModel(modelId) {
      const value = String(modelId || '').trim();
      return Boolean(value) && !isExternalModel(value);
    },

    parseModel(modelId) {
      const value = String(modelId || '').trim();
      if (!value || isExternalModel(value)) return null;
      return { engine: 'codex', platform: 'codex', rawModel: value, fullModel: value };
    },

    getHealth() {
      const enabled = Boolean(isEnabled());
      const binary = String(getBinary() || 'codex');
      const version = getVersion() || null;
      if (!enabled) {
        return {
          enabled: false,
          available: false,
          authenticated: false,
          status: 'disabled',
          reason: 'Disabled via CWEB_DISABLE_CODEX=1',
          binary,
        };
      }
      const available = Boolean(isAvailable());
      if (!available) {
        return {
          enabled: true,
          available: false,
          authenticated: false,
          status: 'unavailable',
          reason: getFatalError() || 'Codex runtime unavailable',
          binary,
        };
      }
      const c = client();
      const ready = Boolean(c?.isReady?.());
      const fatalError = getFatalError();
      return {
        enabled: true,
        available: true,
        authenticated: ready,
        requiresAuth: false,
        status: ready && !fatalError ? 'ready' : 'degraded',
        ...(version ? { version } : {}),
        ...(fatalError ? { error: fatalError } : {}),
        binary,
      };
    },

    getRuntimeDetailSpec() {
      return {
        id: 'codex',
        binary: getBinary(),
        disabled: !isEnabled(),
      };
    },

    async readAuth() {
      if (!isEnabled() || !isAvailable()) {
        return {
          enabled: Boolean(isEnabled()),
          available: false,
          authenticated: false,
          accountType: null,
          email: null,
          planType: null,
          requiresOpenaiAuth: false,
        };
      }
      try {
        const resAccount = await client().request('account/read', {});
        const acc = resAccount?.account || null;
        return {
          enabled: true,
          available: true,
          authenticated: Boolean(acc) || resAccount?.requiresOpenaiAuth === false,
          accountType: acc?.type || (resAccount?.requiresOpenaiAuth === false ? 'local' : null),
          email: acc?.email || null,
          planType: acc?.planType || null,
          requiresOpenaiAuth: Boolean(resAccount?.requiresOpenaiAuth),
        };
      } catch {
        return {
          enabled: true,
          available: Boolean(client()?.isReady?.()),
          authenticated: false,
          accountType: null,
          email: null,
          planType: null,
          requiresOpenaiAuth: false,
        };
      }
    },

    handlesAuthAction(action) {
      return action === 'codex-login' || action === 'codex-logout';
    },

    async handleAuthAction(action) {
      if (!isEnabled() || !isAvailable()) {
        return {
          ok: false,
          error: !isEnabled()
            ? 'OpenAI Codex 引擎当前已禁用（CWEB_DISABLE_CODEX=1）。'
            : 'OpenAI Codex 运行时当前不可用。',
        };
      }
      if (action === 'codex-login') {
        const loginRes = await client().request('account/login/start', { type: 'chatgpt' });
        const codexAuthUrl = loginRes?.authUrl || null;
        return {
          ok: Boolean(codexAuthUrl),
          authUrl: codexAuthUrl,
          loginId: loginRes?.loginId || null,
          ...(codexAuthUrl ? {} : { error: '未能从 OpenAI Codex 获取 OAuth 授权链接，请稍后重试。' }),
        };
      }
      if (action === 'codex-logout') {
        await client().request('account/logout', {});
        return { ok: true, loggedOut: true };
      }
      return { ok: false, error: `Unsupported Codex auth action: ${action}` };
    },
  };
}
