import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';

function bool(name, fallback) {
  const value = process.env[name];
  if (value == null || value === '') return fallback;
  return !['0', 'false', 'no', 'off'].includes(value.toLowerCase());
}

function integer(name, fallback, min, max) {
  const parsed = Number.parseInt(process.env[name] ?? '', 10);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.max(min, Math.min(max, parsed));
}

function list(name, fallback = []) {
  const value = process.env[name];
  if (value == null || value.trim() === '') return [...fallback];
  return [...new Set(value.split(',').map((item) => item.trim()).filter(Boolean))];
}

function choice(name, fallback, allowed) {
  const value = (process.env[name] || '').trim().toLowerCase();
  return allowed.includes(value) ? value : fallback;
}

function allowedList(name, allowed) {
  return list(name).filter((value) => allowed.includes(value));
}

const home = os.homedir();
const stateHome = process.env.XDG_STATE_HOME || path.join(home, '.local', 'state');
const configHome = process.env.XDG_CONFIG_HOME || path.join(home, '.config');
// 50 MiB of file data needs about 67 MiB on the base64-only filesystem RPC.
// Reserve room for protocol/path metadata, and keep explicitly smaller
// transport budgets honest by reducing the advertised file limit with them.
const maxStdinBufferBytes = integer('CWEB_MAX_STDIN_BUFFER', 96 * 1024 * 1024, 64 * 1024, 128 * 1024 * 1024);
const maxAttachmentBytes = Math.min(
  integer('CWEB_ATTACHMENT_MAX_BYTES', 50 * 1024 * 1024, 1024, 64 * 1024 * 1024),
  Math.max(0, Math.floor((maxStdinBufferBytes - 64 * 1024) / 4) * 3),
);

export const config = Object.freeze({
  host: process.env.CWEB_HOST || '127.0.0.1',
  port: integer('CWEB_PORT', 4173, 0, 65535),
  codexEnabled: !bool('CWEB_DISABLE_CODEX', false),
  requireCodex: bool('CWEB_REQUIRE_CODEX', false),
  codexBin: process.env.CWEB_CODEX_BIN || 'codex',
  // Keep stdio as the library/portable default. The Linux installer opts into
  // a separately supervised official WebSocket App Server so a Web gateway
  // restart does not own or terminate an in-flight official Turn.
  codexTransport: choice('CWEB_CODEX_TRANSPORT', 'stdio', ['stdio', 'websocket']),
  codexServerUrl: process.env.CWEB_CODEX_SERVER_URL || 'ws://127.0.0.1:43999',
  workspace: path.resolve(process.env.CWEB_WORKSPACE || process.cwd()),
  stateDir: path.resolve(process.env.CWEB_STATE_DIR || path.join(stateHome, 'codex-app-server-web')),
  configDir: path.resolve(process.env.CWEB_CONFIG_DIR || path.join(configHome, 'codex-app-server-web')),
  collectionRoot: path.resolve(process.env.CWEB_COLLECTION_ROOT || path.join(home, 'CodexProjects')),
  // Ordinary Web conversations receive an independent cwd below this root.
  // The value is only a default; the persisted conversation-settings file
  // wins after the first explicit PATCH.
  conversationRoot: path.resolve(process.env.CWEB_CONVERSATION_ROOT || path.join(home, 'CodexConversations')),
  requireAuth: bool('CWEB_REQUIRE_AUTH', true),
  // Negotiate experimental pagination when the installed runtime exports it.
  // The browser checks the actual schema and falls back to stable reads if
  // optional history methods are absent or rejected by the runtime.
  experimental: bool('CWEB_EXPERIMENTAL', true),
  publicOrigin: process.env.CWEB_PUBLIC_ORIGIN || '',
  token: process.env.CWEB_TOKEN || (process.env.CWEB_TOKEN_FILE ? fs.readFileSync(process.env.CWEB_TOKEN_FILE, 'utf8').trim() : ''),
  accessProfile: choice('CWEB_ACCESS_PROFILE', 'full', ['read', 'coding', 'admin', 'full']),
  // Opt-in bridge to the official Codex Full access combination. The Web
  // control file can change this after startup without touching Codex config.
  autonomousMode: bool('CWEB_AUTONOMOUS_MODE', false),
  // Receive every official notification by default. The browser keeps
  // transport-only events out of the conversation while retaining them in its
  // bounded Official Events observer. Operators may still opt out explicitly.
  notificationOptOut: list('CWEB_NOTIFICATION_OPT_OUT'),
  mcpAppsEnabled: bool('CWEB_MCP_APPS', true),
  chatgptScope: choice('CWEB_CHATGPT_SCOPE', 'personal', ['personal', 'all']),
  sharedAccountAppIds: list('CWEB_SHARED_ACCOUNT_APP_IDS'),
  mcpAppPermissions: allowedList('CWEB_MCP_APP_PERMISSIONS', ['camera', 'microphone', 'geolocation', 'clipboardWrite']),
  dynamicToolsFile: process.env.CWEB_DYNAMIC_TOOLS_FILE ? path.resolve(process.env.CWEB_DYNAMIC_TOOLS_FILE) : '',
  rpcTimeoutMs: integer('CWEB_RPC_TIMEOUT_MS', 600_000, 1_000, 3_600_000),
  // Up to ten native image previews can share one Turn request. Raw files
  // have their own streamed endpoint and never count against this JSON limit.
  bodyLimit: integer('CWEB_BODY_LIMIT', 16 * 1024 * 1024, 16 * 1024, 32 * 1024 * 1024),
  maxAttachmentBytes,
  maxPendingRpc: integer('CWEB_MAX_PENDING_RPC', 64, 1, 512),
  maxStdinBufferBytes,
  // A loaded official thread can legitimately arrive as one large JSONL response.
  // Keep the hard upper bound, but make the default large enough for real history.
  maxJsonlLineBytes: integer('CWEB_MAX_JSONL_LINE', 128 * 1024 * 1024, 1024 * 1024, 128 * 1024 * 1024),
  sseMaxBufferBytes: integer('CWEB_SSE_MAX_BUFFER', 2 * 1024 * 1024, 64 * 1024, 32 * 1024 * 1024),
  eventMaxBytes: integer('CWEB_EVENT_MAX_BYTES', 16 * 1024 * 1024, 1024 * 1024, 64 * 1024 * 1024),
  restartMaxDelayMs: integer('CWEB_RESTART_MAX_DELAY_MS', 30_000, 1_000, 120_000),
  museBaseUrl: (process.env.CWEB_MUSE_BASE_URL || '').trim(),
  museApiKey: (process.env.CWEB_MUSE_API_KEY || '').trim(),
  museLabel: (process.env.CWEB_MUSE_LABEL || 'Muse').trim() || 'Muse',
  dotsBaseUrl: (process.env.CWEB_DOTS_BASE_URL || '').trim(),
  dotsApiKey: (process.env.CWEB_DOTS_API_KEY || '').trim(),
  dotsLabel: (process.env.CWEB_DOTS_LABEL || 'Dots').trim() || 'Dots',
  companionsOauthConfig: (process.env.CWEB_COMPANIONS_OAUTH_CONFIG || '').trim(),
  companionsPublicMcpUrl: (process.env.CWEB_COMPANIONS_PUBLIC_MCP_URL || '').trim(),
  dotsStateDir: (process.env.CWEB_DOTS_STATE_DIR || '').trim(),
  museStateDir: (process.env.CWEB_MUSE_STATE_DIR || '').trim(),
  museDoorbellId: (process.env.CWEB_MUSE_DOORBELL_ID || '').trim(),
  geminiLabel: (process.env.CWEB_GEMINI_LABEL || 'Gemini').trim() || 'Gemini',
  geminiStateDir: (process.env.CWEB_GEMINI_STATE_DIR || '').trim(),
  geminiResendApiKey: (process.env.CWEB_GEMINI_RESEND_API_KEY || '').trim(),
  geminiResendKeyFile: (process.env.CWEB_GEMINI_RESEND_KEY_FILE || '').trim(),
  geminiDoorbellFrom: (process.env.CWEB_GEMINI_DOORBELL_FROM || '').trim(),
  geminiDoorbellTo: (process.env.CWEB_GEMINI_DOORBELL_TO || '').trim(),
  geminiAgentMainDoorbellTag: (process.env.CWEB_GEMINI_AGENT_MAIN_DOORBELL_TAG || '').trim(),
  cloudBrowserUrl: (process.env.CWEB_CLOUD_BROWSER_URL || '').trim(),
  cloudBrowserCompanionPaths: {
    dots: (process.env.CWEB_DOTS_CONVERSATION_PATH || '').trim(),
    gemini: (process.env.CWEB_GEMINI_CONVERSATION_PATH || '').trim(),
  },
  cloudBrowserAdminUrl: (process.env.CWEB_CLOUD_BROWSER_ADMIN_URL || '').trim(),
  cloudBrowserAdminToken: (process.env.CWEB_CLOUD_BROWSER_ADMIN_TOKEN || '').trim(),
  flowMcpUrl: (process.env.CWEB_FLOW_MCP_URL || '').trim(),
});
