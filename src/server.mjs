import fs from 'node:fs';
import http from 'node:http';
import { randomUUID, createHash } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { config as hostConfig } from './config.mjs';
import { CollectionHost, collectionContext, runtimeState, scopedConfig, scopeError } from './collection-host.mjs';
import { RemoteCollections } from './collection-remote.mjs';
import { CollectionLocations } from './collection-locations.mjs';
import { browseCollectionDirectories, createCollectionDirectory } from './collection-directories.mjs';
import { applyCollectionMemory } from './collection-memory.mjs';
import { RATE_LIMIT_EVENT, RATE_LIMIT_STATE_NAME, RateLimitMonitor } from './usage-monitor.mjs';
const config = scopedConfig(hostConfig);
import {
  ATTACHMENT_DIRECTORY,
  ATTACHMENT_RETENTION_DAYS,
  attachmentFilePath,
  attachmentStagingDirectory,
  pruneTrackedAttachmentArtifacts,
  rememberAttachmentWorkspace,
} from './attachment-maintenance.mjs';
import { CodexAppServer, CodexClientBusyError, CodexRpcError } from './codex-client.mjs';
import { DynamicToolHost } from './dynamic-tool-host.mjs';
import { OfficialSchemaRegistry } from './schema-registry.mjs';
import { pruneStateArtifacts } from './state-maintenance.mjs';
import { ConversationStore } from './conversation-store.mjs';
import { ContextSettings } from './context-settings.mjs';
import { RollingSessions } from './rolling-sessions.mjs';
import { sessionState } from './session-state.mjs';
import { CodexEarlyCompaction } from './early-compaction.mjs';
import { assertDeclaredAttachmentSize, pipeAttachmentBody } from './attachment-upload.mjs';
import { writeAttachmentViaStdio } from './attachment-file-client.mjs';
import {
  SessionStore, SlidingRateLimit, canonicalExactOrigin, isLoopbackHost, json, parseCookies,
  readJson, safeEqualText, sameOrigin, secureHeaders,
} from './security.mjs';
import { PLATFORM_ONLY_SERVER_REQUESTS, protocolSupportSummary } from '../public/protocol-support.js';
import { MCP_APPS_EXTENSION, MCP_APPS_MIME } from '../public/mcp-app-core.js';

const APP_VERSION = '0.4.0';
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const publicDir = path.join(root, 'public');
const schemaDir = path.join(config.stateDir, config.experimental ? 'schema-experimental' : 'schema-stable');
const controlFile = path.join(config.stateDir, 'control.json');
fs.mkdirSync(config.stateDir, { recursive: true, mode: 0o700 });
const stateMaintenance = pruneStateArtifacts(config.stateDir);
if (stateMaintenance.removed.length) console.log(`Removed ${stateMaintenance.removed.length} stale schema swap artifact(s)`);
const trackedAttachmentWorkspaces = new Set([config.workspace]);
try { rememberAttachmentWorkspace(config.stateDir, config.workspace); } catch (error) { console.error(`Attachment workspace registry unavailable: ${error.message}`); }
const attachmentMaintenance = pruneTrackedAttachmentArtifacts(config.stateDir, { fallbackWorkspaces: [...trackedAttachmentWorkspaces] });
if (attachmentMaintenance.removed.length || attachmentMaintenance.stagingRemoved.length) {
  console.log(`Removed ${attachmentMaintenance.removed.length} expired attachment artifact(s) and ${attachmentMaintenance.stagingRemoved.length} upload staging file(s)`);
}
const attachmentMaintenanceTimer = setInterval(() => {
  try {
    const result = pruneTrackedAttachmentArtifacts(config.stateDir, { fallbackWorkspaces: [...trackedAttachmentWorkspaces] });
    if (result.removed.length || result.stagingRemoved.length) {
      console.log(`Removed ${result.removed.length} expired attachment artifact(s) and ${result.stagingRemoved.length} upload staging file(s)`);
    }
  } catch (error) {
    console.error(`Attachment maintenance failed: ${error.message}`);
  }
}, 60 * 60 * 1000);
attachmentMaintenanceTimer.unref?.();

let registry;
const AUTONOMOUS_POLICY_FIELDS = {
  'thread/start': ['approvalPolicy', 'sandbox', 'permissions'],
  'thread/resume': ['approvalPolicy', 'sandbox', 'permissions'],
  'thread/fork': ['approvalPolicy', 'sandbox', 'permissions'],
  'thread/settings/update': ['approvalPolicy', 'sandboxPolicy', 'permissions'],
  'turn/start': ['approvalPolicy', 'sandboxPolicy', 'permissions'],
  'command/exec': ['sandboxPolicy', 'permissionProfile'],
};
function autonomousPolicySupport() {
  const methods = Object.fromEntries(Object.entries(AUTONOMOUS_POLICY_FIELDS).map(([method, fields]) => {
    const properties = registry?.getRequest(method)?.paramsSchema?.properties || {};
    return [method, fields.filter((field) => Object.hasOwn(properties, field))];
  }));
  const has = (method, field) => methods[method]?.includes(field);
  return {
    supported: Boolean(has('thread/start', 'approvalPolicy') && has('thread/start', 'sandbox')
      && has('turn/start', 'approvalPolicy') && has('turn/start', 'sandboxPolicy')),
    methods,
  };
}
function autonomousExecutionEnabled() {
  return controlState.autonomousMode === true
    && controlState.webWriteEnabled !== false
    && config.accessProfile !== 'read'
    && autonomousPolicySupport().supported;
}

const DEFAULT_CONTROL_STATE = { webWriteEnabled: true, autonomousMode: config.autonomousMode };
function loadControlState() {
  try {
    const value = JSON.parse(fs.readFileSync(controlFile, 'utf8'));
    return {
      webWriteEnabled: value?.webWriteEnabled !== false,
      autonomousMode: typeof value?.autonomousMode === 'boolean' ? value.autonomousMode : config.autonomousMode,
    };
  } catch {
    return { ...DEFAULT_CONTROL_STATE };
  }
}
let controlState = loadControlState();
function controlSnapshot() {
  const support = autonomousPolicySupport();
  return {
    ...controlState,
    effectiveWebWriteEnabled: controlState.webWriteEnabled && config.accessProfile !== 'read',
    effectiveAutonomousMode: autonomousExecutionEnabled(),
    autonomousSupported: support.supported,
  };
}
function saveControlState(next) {
  controlState = {
    webWriteEnabled: next?.webWriteEnabled !== false,
    autonomousMode: typeof next?.autonomousMode === 'boolean' ? next.autonomousMode : controlState.autonomousMode,
  };
  const temporary = `${controlFile}.tmp-${process.pid}`;
  fs.writeFileSync(temporary, `${JSON.stringify(controlState)}\n`, { mode: 0o600 });
  fs.renameSync(temporary, controlFile);
  try { fs.chmodSync(controlFile, 0o600); } catch { /* best effort on non-POSIX filesystems */ }
  return controlSnapshot();
}

if (config.requireAuth && !config.token) {
  console.error('CWEB_TOKEN is required when CWEB_REQUIRE_AUTH=1. Run scripts/install-linux.sh or set a strong token.');
  process.exit(2);
}
if (!isLoopbackHost(config.host) && !config.requireAuth) {
  console.error('Refusing non-loopback bind while authentication is disabled.');
  process.exit(2);
}
if (config.dynamicToolsFile && !config.experimental) {
  console.error('CWEB_DYNAMIC_TOOLS_FILE requires CWEB_EXPERIMENTAL=1 because thread/start.dynamicTools is an official experimental field.');
  process.exit(2);
}
if (config.publicOrigin) {
  if (canonicalExactOrigin(config.publicOrigin) !== config.publicOrigin) {
    console.error('CWEB_PUBLIC_ORIGIN must be an exact http(s) origin with no path, query, fragment, or credentials.');
    process.exit(2);
  }
}
if (config.codexTransport === 'websocket') {
  let parsed;
  try { parsed = new URL(config.codexServerUrl); } catch { parsed = null; }
  if (!parsed || !['ws:', 'wss:'].includes(parsed.protocol) || !isLoopbackHost(parsed.hostname)
      || parsed.username || parsed.password || parsed.search || parsed.hash || (parsed.pathname && parsed.pathname !== '/')) {
    console.error('CWEB_CODEX_SERVER_URL must be a loopback ws(s) URL without credentials, query, fragment, or path.');
    process.exit(2);
  }
}

try {
  registry = new OfficialSchemaRegistry({
    dir: schemaDir, codexBin: config.codexBin, experimental: config.experimental,
    refresh: process.env.CWEB_SCHEMA_REFRESH !== '0',
  });
} catch (error) {
  console.error(`Failed to load official Codex schemas: ${error.message}`);
  process.exit(3);
}

let dynamicToolHost;
try { dynamicToolHost = DynamicToolHost.load(config.dynamicToolsFile); }
catch (error) {
  console.error(`Failed to load Dynamic Tool Host configuration: ${error.message}`);
  process.exit(2);
}

if (dynamicToolHost.size) {
  const descriptor = registry.getRequest('thread/start');
  if (!config.experimental || !descriptor?.paramsSchema?.properties?.dynamicTools) {
    console.error('Loaded official protocol does not expose experimental thread/start.dynamicTools; refusing to advertise configured Dynamic Tools.');
    process.exit(3);
  }
}

const MCP_REQUIRED_METHODS = ['mcpServerStatus/list', 'mcpServer/resource/read', 'mcpServer/tool/call'];
if (config.mcpAppsEnabled) {
  const missing = MCP_REQUIRED_METHODS.filter((method) => !registry.getRequest(method));
  if (missing.length) {
    console.error(`Loaded official protocol cannot support MCP Apps Host; missing methods: ${missing.join(', ')}`);
    process.exit(3);
  }
}

const clientCapabilities = {
  extensions: {
    ...(config.mcpAppsEnabled ? { [MCP_APPS_EXTENSION]: { mimeTypes: [MCP_APPS_MIME] } } : {}),
  },
  ...(config.notificationOptOut.length ? { optOutNotificationMethods: config.notificationOptOut } : {}),
};

const codexOptions = {
  codexBin: config.codexBin, cwd: config.workspace, experimental: config.experimental,
  transport: config.codexTransport, serverUrl: config.codexServerUrl,
  capabilities: clientCapabilities, timeoutMs: config.rpcTimeoutMs, maxPending: config.maxPendingRpc,
  maxServerRequests: config.maxPendingRpc, maxStdinBufferBytes: config.maxStdinBufferBytes,
  maxLineBytes: config.maxJsonlLineBytes,
};
const defaultCodex = new CodexAppServer(codexOptions);
const defaultScope = { client: defaultCodex, state: runtimeState() };
const contextSettings = new ContextSettings(path.join(hostConfig.stateDir, 'context-settings.json'));
const earlyCompactionControllers = new WeakMap();
function earlyCompactionController() {
  const client = collectionContext.getStore()?.client || defaultCodex;
  if (!earlyCompactionControllers.has(client)) earlyCompactionControllers.set(client, new CodexEarlyCompaction({
    settings: () => contextSettings.get(),
    writable: () => controlState.webWriteEnabled !== false && config.accessProfile !== 'read',
    supported: () => Boolean(registry.getRequest('thread/compact/start')),
    request: (method, params) => client.request(method, params, config.rpcTimeoutMs),
    warn: error => console.error(`[early-compaction] ${error.code || 'COMPACTION_FAILED'}`),
  }));
  return earlyCompactionControllers.get(client);
}
function sendOfficialWithContextPolicy(method, params, signal) {
  const controller = earlyCompactionController();
  const contextRevision = controller.revision(params.threadId);
  if (['turn/start', 'turn/steer', 'review/start'].includes(method) && controller.isCompacting(params.threadId)) {
    throw Object.assign(new Error('Context compaction is in progress. Please retry when it finishes.'), { code: 'CONTEXT_COMPACTION_BUSY', status: 409 });
  }
  return codex.request(method, params, config.rpcTimeoutMs, signal).then(result => {
    if (method === 'thread/read') controller.snapshot(params.threadId, result, contextRevision);
    if (['turn/start', 'turn/steer', 'review/start'].includes(method)) controller.own(params.threadId);
    return result;
  });
}
const scopeState = () => (collectionContext.getStore() || defaultScope).state;
// The account's rate limits for the sidebar meter. Every collection runtime signs in with the same account, so their
// turns and notifications feed this monitor too, but every read goes through the default runtime.
const rateLimits = new RateLimitMonitor({
  read: () => defaultCodex.request('account/rateLimits/read', {}, config.rpcTimeoutMs),
  publish: (snapshot) => pushEvent(RATE_LIMIT_EVENT, snapshot),
  stateFile: path.join(config.stateDir, RATE_LIMIT_STATE_NAME),
  hasClients: () => sseClients.size > 0,
  log: { warn: (message) => console.error(`[usage] ${message}`) },
});
const codex = new Proxy({}, { get(_target, key) {
  const client = collectionContext.getStore()?.client || defaultCodex;
  const value = client[key];
  return typeof value === 'function' ? value.bind(client) : value;
} });
const scopedMap = (key) => new Proxy({}, { get(_target, property) {
  const map = scopeState()[key];
  return typeof map[property] === 'function' ? map[property].bind(map) : map[property];
} });

// Keep browser leases and logout revocations across normal gateway restarts.
// Only cookie digests are persisted; the private CWEB_TOKEN never enters the
// Codex child environment.
const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;
// The legacy verifier accepts existing cookies only within their original 12-hour window.
// New/renewed cookies retain their identity and use a durable seven-day sliding lease.
const sessions = new RollingSessions({ legacy: new SessionStore(12 * 60 * 60 * 1000, 256, config.token),
  ttlMs: SESSION_TTL_MS, fingerprint: createHash('sha256').update('rolling-v1:' + config.token).digest('hex'),
  ...sessionState(path.join(hostConfig.stateDir, 'browser-sessions.json')),
});
await sessions.init();
const loginRate = new SlidingRateLimit(6, 60_000);
// Each browser gets an independent bounded queue. A slow mobile connection
// must never make another Web tab lose its event stream.
const sseClients = new Map();
// A lost HTTP response must not turn a single accepted turn/start or turn/steer
// into a second upstream request when the client retries with the same official
// clientUserMessageId. This is an in-memory, bounded result cache: it never
// edits Codex history and expires well before a normal browser session.
const TURN_START_DEDUPE_TTL_MS = 10 * 60 * 1000;
const TURN_START_DEDUPE_MAX = 1024;
// No individual SSE frame may consume the entire per-client backpressure
// budget. Oversized official events are represented by compact metadata and
// recovered through authoritative reads.
const SSE_FRAME_SAFETY_MARGIN = 1024;
const sseEventMaxBytes = Math.max(1024, Math.min(
  config.eventMaxBytes,
  config.sseMaxBufferBytes - SSE_FRAME_SAFETY_MARGIN,
));
const turnStartDedupe = scopedMap('dedupe');
// `turn/plan/updated` is an event snapshot, not a persisted Turn item. Keep
// only the currently active snapshots so a fresh Web tab can reconstruct the
// official plan after an SSE reconnect without replaying arbitrary history.
const OFFICIAL_PLAN_REPLAY_TTL_MS = 2 * 60 * 60 * 1000;
const OFFICIAL_PLAN_REPLAY_MAX = 256;
const OFFICIAL_PLAN_REPLAY_BYTES = 512 * 1024;
const OFFICIAL_PLAN_TERMINAL_METHODS = new Set(['turn/completed', 'turn/failed', 'turn/error', 'turn/interrupted', 'turn/aborted', 'turn/cancelled', 'turn/canceled', 'turn/stopped']);
const activeOfficialPlans = scopedMap('plans');
let eventSequence = 0;
const runtimeBootId = defaultScope.state.bootId;
const runtimeStartedAt = defaultScope.state.startedAt;
const MACHINE_ONLY_SERVER_REQUESTS = new Set(PLATFORM_ONLY_SERVER_REQUESTS);

function turnStartDedupeKey(method, params, clientRequestId = '') {
  if (!['turn/start', 'turn/steer', 'review/start', 'thread/fork', 'thread/revert'].includes(method)) return '';
  const threadId = String(params?.threadId || '');
  const clientUserMessageId = String(clientRequestId || params?.clientUserMessageId || '');
  if (!threadId || !clientUserMessageId || clientUserMessageId.length > 256) return '';
  // `turn/start` and `turn/steer` use the same official client id field, but
  // are different operations. Never let a retry of one operation reuse the
  // in-flight promise of the other operation.
  return JSON.stringify([method, threadId, clientUserMessageId]);
}

function pruneTurnStartDedupe(now = Date.now()) {
  for (const [key, entry] of turnStartDedupe) if (entry.expiresAt <= now) turnStartDedupe.delete(key);
  while (turnStartDedupe.size > TURN_START_DEDUPE_MAX) turnStartDedupe.delete(turnStartDedupe.keys().next().value);
}

async function requestOfficial(method, params, signal = null, clientRequestId = '') {
  const key = turnStartDedupeKey(method, params, clientRequestId);
  if (!key) return sendOfficialWithContextPolicy(method, params, signal);
  const fingerprint = createHash('sha256').update(JSON.stringify(['review/start', 'thread/fork', 'thread/revert'].includes(method) ? params : [params.input, params.expectedTurnId || ''])).digest('hex');
  const now = Date.now();
  pruneTurnStartDedupe(now);
  const existing = turnStartDedupe.get(key);
  if (existing && existing.expiresAt > now) {
    if (existing.fingerprint !== fingerprint) throw Object.assign(new Error('The message ID was already used for different input'), { status: 409, code: 'SUBMISSION_ID_CONFLICT' });
    turnStartDedupe.delete(key);
    turnStartDedupe.set(key, existing);
    return existing.promise;
  }
  // A browser disconnect must not cancel a turn request after the official
  // runtime may already have accepted it; the client-side message id and this
  // cache are the duplicate-submission boundary for turn/start and turn/steer.
  const entry = { expiresAt: now + TURN_START_DEDUPE_TTL_MS, fingerprint, promise: sendOfficialWithContextPolicy(method, params) };
  turnStartDedupe.set(key, entry);
  pruneTurnStartDedupe(now);
  try { return await entry.promise; }
  catch (error) {
    // An upstream timeout/disconnection does not prove rejection. Keep that
    // uncertain result reserved; retrying its ID must not submit a new Turn.
    if (!['CODEX_RPC_TIMEOUT', 'CODEX_APP_SERVER_EXITED', 'CODEX_WEBSOCKET_DISCONNECTED'].includes(error.code) && turnStartDedupe.get(key) === entry) turnStartDedupe.delete(key);
    throw error;
  }
}

function officialPlanIdentity(message) {
  const params = message?.params || {};
  const threadId = String(params.threadId || params.thread?.id || params.turn?.threadId || '');
  const turnId = String(params.turnId || params.turn?.id || '');
  return { threadId, turnId, key: threadId && turnId ? `${threadId}:${turnId}` : '' };
}

function pruneOfficialPlanReplay(now = Date.now()) {
  for (const [key, entry] of activeOfficialPlans) if (entry.expiresAt <= now) activeOfficialPlans.delete(key);
  while (activeOfficialPlans.size > OFFICIAL_PLAN_REPLAY_MAX) activeOfficialPlans.delete(activeOfficialPlans.keys().next().value);
}

function rememberOfficialPlanReplay(message) {
  const { threadId, turnId, key } = officialPlanIdentity(message);
  if (!key || !Array.isArray(message?.params?.plan)) return;
  const snapshot = { method: 'turn/plan/updated', params: { ...message.params, threadId, turnId } };
  const bytes = Buffer.byteLength(JSON.stringify(snapshot));
  if (bytes > OFFICIAL_PLAN_REPLAY_BYTES) return;
  activeOfficialPlans.delete(key);
  activeOfficialPlans.set(key, { expiresAt: Date.now() + OFFICIAL_PLAN_REPLAY_TTL_MS, message: snapshot });
  pruneOfficialPlanReplay();
}

function forgetOfficialPlanReplay({ threadId = '', turnId = '' } = {}) {
  const thread = String(threadId || ''), turn = String(turnId || '');
  if (thread && turn) { activeOfficialPlans.delete(`${thread}:${turn}`); return; }
  if (thread) for (const key of activeOfficialPlans.keys()) if (key.startsWith(`${thread}:`)) activeOfficialPlans.delete(key);
  else if (turn) for (const key of activeOfficialPlans.keys()) if (key.endsWith(`:${turn}`)) activeOfficialPlans.delete(key);
}

// Remember turns from their official start until a terminal event. This is
// the gateway's own evidence that a collection runtime is busy, so an MCP
// choice change never stops a running conversation.
function observeRunningTurn(message) {
  const { key } = officialPlanIdentity(message);
  if (!key) return;
  if (message.method === 'turn/started') scopeState().turns.add(key);
  else if (OFFICIAL_PLAN_TERMINAL_METHODS.has(message.method)) scopeState().turns.delete(key);
}

function applyPendingCollectionChoice() {
  const id = collectionContext.getStore()?.collection?.id;
  if (!id) return;
  collections.applyPendingMcpChoice(id).catch((error) => console.error(`[collections] deferred MCP choice not applied: ${error.code || error.message}`));
}

function officialStatusKey(value) {
  return String(value?.type || value || '').toLowerCase().replace(/[\s_-]/g, '');
}

function observeOfficialPlanLifecycle(message) {
  const method = String(message?.method || ''), params = message?.params || {}, { threadId, turnId } = officialPlanIdentity(message);
  if (method === 'turn/plan/updated') { rememberOfficialPlanReplay(message); return; }
  if (OFFICIAL_PLAN_TERMINAL_METHODS.has(method)) { forgetOfficialPlanReplay({ threadId, turnId }); return; }
  if (method === 'thread/status/changed') {
    const status = params.status || params.state || params.thread?.status;
    if (status && !['active', 'running', 'inprogress', 'working', 'progress'].includes(officialStatusKey(status))) forgetOfficialPlanReplay({ threadId });
  }
}

function activeOfficialPlanNotifications(now = Date.now()) {
  pruneOfficialPlanReplay(now);
  const result = [], budget = OFFICIAL_PLAN_REPLAY_BYTES;
  let bytes = 0;
  for (const entry of activeOfficialPlans.values()) {
    const message = entry.message, size = Buffer.byteLength(JSON.stringify(message));
    if (bytes + size > budget) continue;
    result.push(message); bytes += size;
  }
  return result;
}

const CODING_PROFILE_DENY = [
  /^account\/(login|logout|chatgptAuthTokens)/,
  /^config\/(value\/write|batchWrite|mcpServer\/reload)/,
  /^externalAgentConfig\/import/,
  /^feedback\/upload/,
  /^plugin\/(install|uninstall|share\/save)/,
  /^remoteControl\//,
];
const ADMIN_PROFILE_DENY = [/^command\/exec(?:\/|$)/];
// The official App Server documentation labels the Plugin inventory and
// lifecycle surface as under development. Keep all four methods out of the
// stable Web client while preserving them in the explicitly experimental
// protocol profile.
const EXPERIMENTAL_ONLY_CLIENT_REQUESTS = new Set(['plugin/list','plugin/read','plugin/install','plugin/uninstall']);

function methodRisk(method) {
  const name = String(method || '');
  if (/\/(list|read|status|installed|detect|searchOccurrences)$/.test(name) || /^(model\/list|account\/read|config\/read|configRequirements\/read|server\/diagnostics)$/.test(name)) return 'read';
  if (/\/(delete|uninstall|revoke|terminate)$/.test(name) || /^command\/exec(?:\/|$)/.test(name) || /^config\/(value\/write|batchWrite)$/.test(name)) return 'danger';
  if (/^(thread\/(name\/set|metadata\/update|goal\/(set|clear)))$/.test(name)) return 'write';
  if (/\/(create|update|write|install|import|move|start|resume|fork|interrupt|enable|disable|call|upload|login|logout|archive|unarchive)$/.test(name)) return 'write';
  return 'standard';
}

function accessAllows(method) {
  if (config.accessProfile === 'full') return true;
  if (config.accessProfile === 'read') return methodRisk(method) === 'read';
  if (config.accessProfile === 'coding') return !CODING_PROFILE_DENY.some((pattern) => pattern.test(method));
  if (config.accessProfile === 'admin') return !ADMIN_PROFILE_DENY.some((pattern) => pattern.test(method));
  return false;
}

function methodAllowed(method) {
  return (config.experimental || !EXPERIMENTAL_ONLY_CLIENT_REQUESTS.has(method))
    && accessAllows(method) && (controlState.webWriteEnabled || methodRisk(method) === 'read');
}

function rejectExperimentalMethod(res, method) {
  return json(res, 403, {
    error: 'EXPERIMENTAL_METHOD_DISABLED',
    message: '该官方接口仍在开发中；稳定模式不会调用它，请开启 CWEB_EXPERIMENTAL=1。',
    method,
  });
}

function rejectWebWrite(res, method) {
  return json(res, 403, {
    error: 'WEB_WRITE_DISABLED',
    message: '网页写入已关闭；当前页面保持官方历史只读。',
    method,
  });
}

function isActiveWriterRpcError(error) {
  const text = [
    error?.message,
    error?.rpc?.message,
    error?.body?.message,
    error?.body?.rpc?.message,
    error?.body?.rpc?.data?.message,
  ].filter(Boolean).join(' ');
  return /already has an active writer|active writer|currently being written|another (?:official )?client|other official client|thread[^\n]{0,80}(?:being written|is active|has an active)/i.test(text);
}

function eventFrame(type, payload) {
  const event = { type, payload, at: Date.now(), sequence: ++eventSequence };
  const text = JSON.stringify(event);
  const bytes = Buffer.byteLength(text);
  if (bytes <= sseEventMaxBytes) return { event, frame: `id: ${event.sequence}\ndata: ${text}\n\n` };
  const compact = { type: 'eventOversize', payload: { originalType: type, method: payload?.method || null, bytes }, at: Date.now(), sequence: event.sequence };
  return { event: compact, frame: `id: ${compact.sequence}\ndata: ${JSON.stringify(compact)}\n\n` };
}

// A collection runtime is shared by every project in that collection.  The
// official child therefore emits one event stream for all projects, while an
// SSE connection represents one project.  Keep runtime lifecycle signals
// visible to the whole collection, but require an attributable thread for
// protocol data.  An event without a known owner is deliberately dropped from
// collection pages; forwarding it would be a cross-project data leak.
const COLLECTION_RUNTIME_EVENTS = new Set([
  'codexReady', 'codexExit', 'codexError', 'codexRestartFailed',
  'collectionStopped', 'webRestarting', 'heartbeat',
]);
const COLLECTION_THREAD_EVENTS = new Set([
  'notification', 'serverRequest', 'serverRequestUnsupported',
  'serverRequestRejected', 'serverRequestHostError', 'serverRequestAutoHandled',
  'protocolMismatch',
]);
const COLLECTION_GLOBAL_NOTIFICATIONS = new Set(['account/updated', 'account/rateLimits/updated']);
const REQUEST_OWNER_MAX = 4096;

function messageThreadId(value) {
  const params = value?.params && typeof value.params === 'object' ? value.params : null;
  const payload = value?.payload && typeof value.payload === 'object' ? value.payload : null;
  const payloadParams = payload?.params && typeof payload.params === 'object' ? payload.params : null;
  const candidates = [
    value?.threadId, params?.threadId, params?.thread?.id,
    params?.turn?.threadId, params?.turn?.thread?.id,
    params?.item?.threadId, params?.item?.thread?.id, params?.item?.turn?.threadId,
    payload?.threadId, payloadParams?.threadId, payloadParams?.thread?.id,
    payloadParams?.turn?.threadId, payloadParams?.turn?.thread?.id,
  ];
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate.trim()) return candidate.trim();
  }
  return '';
}

function messageCwd(value) {
  const params = value?.params && typeof value.params === 'object' ? value.params : null;
  const payload = value?.payload && typeof value.payload === 'object' ? value.payload : null;
  const payloadParams = payload?.params && typeof payload.params === 'object' ? payload.params : null;
  const candidates = [
    value?.cwd, params?.cwd, params?.thread?.cwd, params?.turn?.cwd,
    params?.item?.cwd, params?.item?.thread?.cwd,
    payload?.cwd, payloadParams?.cwd, payloadParams?.thread?.cwd,
    payloadParams?.turn?.cwd, payloadParams?.item?.cwd,
  ];
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate.trim()) return candidate.trim();
  }
  return '';
}

function resolvedPath(value) {
  if (typeof value !== 'string' || !value.trim()) return '';
  try { return path.resolve(value); } catch { return ''; }
}

function runtimeScope(scope) { return scope?.runtime || scope || null; }

function threadPathMap(scope) {
  const runtime = runtimeScope(scope);
  return runtime?.threads || scope?.threads || null;
}

function collectionEventProjectPath(scope, value) {
  const threadId = messageThreadId(value);
  const threads = threadPathMap(scope);
  if (threadId && typeof threads?.get === 'function') {
    const mapped = resolvedPath(threads.get(threadId));
    if (mapped) return mapped;
  }
  return resolvedPath(messageCwd(value));
}

function requestOwnerMap(scope) {
  const runtime = runtimeScope(scope);
  if (!runtime) return null;
  if (!(runtime.requestOwners instanceof Map)) runtime.requestOwners = new Map();
  return runtime.requestOwners;
}

function requestOwnerPath(scope, message) {
  const id = String(message?.id ?? '');
  const owners = requestOwnerMap(scope);
  // Prefer the current request's explicit thread/cwd over a remembered id.
  // Official runtimes may reuse numeric request ids after a restart.
  const owner = collectionEventProjectPath(scope, message);
  if (id && owner) {
    owners.set(id, owner);
    while (owners.size > REQUEST_OWNER_MAX) owners.delete(owners.keys().next().value);
    return owner;
  }
  const remembered = id && owners?.get(id);
  if (remembered) return remembered;
  return owner;
}

function notificationOwnerPath(scope, message) {
  const params = message?.params || {};
  if (message?.method === 'serverRequest/resolved') {
    const direct = collectionEventProjectPath(scope, message);
    if (direct) return direct;
    const requestId = params.requestId ?? params.id;
    if (requestId !== undefined) return requestOwnerMap(scope)?.get(String(requestId)) || '';
  }
  return collectionEventProjectPath(scope, message);
}

function collectionEventPayload(type, payload, client, scope) {
  if (!client.collectionId) return payload;
  if (type === 'controlChanged' || type === RATE_LIMIT_EVENT || COLLECTION_RUNTIME_EVENTS.has(type)) return payload;
  if (type === 'serverRequestsCleared') {
    const ids = Array.isArray(payload?.ids) ? payload.ids : [];
    const owners = requestOwnerMap(scope);
    const visible = ids.filter((id) => {
      const owner = owners?.get(String(id));
      if (client.collectionOnly) return Boolean(collectionProjectForPath(scope, owner));
      return owner === client.projectPath || collectionProjectForPath(scope, owner)?.path === client.projectPath;
    });
    return visible.length ? { ...payload, ids: visible } : undefined;
  }
  if (!COLLECTION_THREAD_EVENTS.has(type)) return undefined;
  if (type === 'notification' && COLLECTION_GLOBAL_NOTIFICATIONS.has(payload?.method)) return payload;
  const owner = type === 'serverRequest'
    ? requestOwnerPath(scope, payload)
    : notificationOwnerPath(scope, payload);
  if (!owner) return undefined;
  if (client.collectionOnly) return collectionProjectForPath(scope, owner) ? payload : undefined;
  return client.projectPath && (owner === client.projectPath || collectionProjectForPath(scope, owner)?.path === client.projectPath)
    ? payload : undefined;
}

function removeSseClient(res, { destroy = false } = {}) {
  const client = sseClients.get(res);
  if (client?.drainListener) {
    try { res.off('drain', client.drainListener); } catch { /* response may already be closed */ }
    client.drainListener = null;
  }
  sseClients.delete(res);
  if (destroy && !res.destroyed) {
    try { res.destroy(); } catch { /* already closed */ }
  }
}

function failSseClient(res) {
  removeSseClient(res, { destroy: true });
  return false;
}

function resumeSseClient(client) {
  if (!sseClients.has(client.res)) return;
  client.drainListener = null;
  client.blocked = false;
  while (client.queue.length) {
    const frame = client.queue.shift();
    client.queuedBytes = Math.max(0, client.queuedBytes - Buffer.byteLength(frame));
    try {
      if (!client.res.write(frame)) {
        client.blocked = true;
        client.drainListener = () => resumeSseClient(client);
        client.res.once('drain', client.drainListener);
        return;
      }
    } catch {
      failSseClient(client.res);
      return;
    }
  }
}

function writeSse(res, frame) {
  const client = sseClients.get(res);
  if (!client || res.destroyed || res.writableEnded) return failSseClient(res);
  const bytes = Buffer.byteLength(frame);
  if (bytes > config.sseMaxBufferBytes) return failSseClient(res);
  if (client.blocked || res.writableNeedDrain || res.writableLength > config.sseMaxBufferBytes) {
    if (client.queuedBytes + bytes > config.sseMaxBufferBytes) return failSseClient(res);
    client.queue.push(frame);
    client.queuedBytes += bytes;
    if (!client.drainListener) {
      client.blocked = true;
      client.drainListener = () => resumeSseClient(client);
      res.once('drain', client.drainListener);
    }
    return true;
  }
  try {
    if (!res.write(frame)) {
      client.blocked = true;
      client.drainListener = () => resumeSseClient(client);
      res.once('drain', client.drainListener);
    }
    return true;
  } catch {
    return failSseClient(res);
  }
}

function pushEvent(type, payload) {
  const scope = collectionContext.getStore();
  const id = scope?.collection?.id || '';
  let sharedFrame = null;
  for (const [res, client] of sseClients) {
    if (type !== 'controlChanged' && type !== RATE_LIMIT_EVENT && client.collectionId !== id) continue;
    const visiblePayload = collectionEventPayload(type, payload, client, scope);
    if (visiblePayload === undefined) continue;
    if (visiblePayload === payload) {
      sharedFrame ||= eventFrame(type, payload).frame;
      writeSse(res, sharedFrame);
    } else {
      writeSse(res, eventFrame(type, visiblePayload).frame);
    }
  }
}

function rejectUnknownServerRequest(message) {
  try { codex.respondError(message.id, { code: -32601, message: `Server request is not present in the loaded official schema: ${message.method}` }); }
  catch { /* child may already be gone */ }
  requestOwnerMap(collectionContext.getStore())?.delete(String(message.id));
}

function rejectMachineOnlyServerRequest(message) {
  try {
    codex.respondError(message.id, { code: -32601, message: `Codex App Server Web does not advertise or implement the platform-only client capability required by ${message.method}` });
  } catch { /* child may already be gone */ }
  pushEvent('serverRequestUnsupported', { method: message.method, reason: 'platform-only-client-capability', threadId: messageThreadId(message) || null });
  requestOwnerMap(collectionContext.getStore())?.delete(String(message.id));
}

function rejectDynamicToolRequest(message, reason) {
  const namespace = String(message.params?.namespace || 'codex_app');
  const tool = String(message.params?.tool || 'unknown');
  const configured = dynamicToolHost.size > 0;
  const detail = configured
    ? `Dynamic Tool is not registered: ${namespace}:${tool}`
    : `Dynamic Tool Host is not configured for ${namespace}:${tool}`;
  try { codex.respondError(message.id, { code: -32601, message: detail }); }
  catch { /* child may already be gone */ }
  // An unavailable dynamic tool is already answered with an official RPC
  // error. Do not surface the host's internal rejection as a fake approval or
  // a protocol card in the human-facing timeline. Configured-but-unregistered
  // tools remain auditable; an entirely unconfigured host stays invisible.
  if (configured) pushEvent('serverRequestUnsupported', {
    method: message.method, reason, message: detail, namespace, tool, threadId: messageThreadId(message) || null,
  });
  requestOwnerMap(collectionContext.getStore())?.delete(String(message.id));
  return true;
}

async function autoHandleServerRequest(message) {
  if (message.method === 'currentTime/read') {
    if (!config.experimental) return false;
    codex.respond(message.id, { currentTimeAt: Math.floor(Date.now() / 1000) });
    pushEvent('serverRequestAutoHandled', { method: message.method });
    requestOwnerMap(collectionContext.getStore())?.delete(String(message.id));
    return true;
  }
  if (message.method === 'item/tool/call') {
    if (collectionContext.getStore()?.collection) return rejectDynamicToolRequest(message, 'collection-host-tools-disabled');
    if (dynamicToolHost.canHandle(message.params)) {
      const result = await dynamicToolHost.handle(message.params);
      if (result) codex.respond(message.id, result);
      else return false;
      pushEvent('serverRequestAutoHandled', { method: message.method, tool: message.params?.tool || null, namespace: message.params?.namespace || null, threadId: messageThreadId(message) || null });
      requestOwnerMap(collectionContext.getStore())?.delete(String(message.id));
      return true;
    }
    return rejectDynamicToolRequest(message, dynamicToolHost.size ? 'dynamic-tool-not-registered' : 'dynamic-tool-host-unconfigured');
  }
  return false;
}

function bindCodexEvents(client, scope) {
  const on = (event, handler) => client.on(event, (...args) => collectionContext.run(scope, () => handler(...args)));
on('serverRequest', (message) => {
  if (collectionContext.getStore()?.collection) requestOwnerPath(scope, message);
  if (!registry.getServerRequest(message.method)) {
    pushEvent('protocolMismatch', { direction: 'serverRequest', method: message.method, threadId: messageThreadId(message) || null });
    rejectUnknownServerRequest(message);
    return;
  }
  if (MACHINE_ONLY_SERVER_REQUESTS.has(message.method)) { rejectMachineOnlyServerRequest(message); return; }
  void autoHandleServerRequest(message).then((handled) => {
    if (handled) return;
    const bytes = Buffer.byteLength(JSON.stringify(message));
    if (bytes > sseEventMaxBytes) {
      try { codex.respondError(message.id, { code: -32602, message: `Server request exceeds Web client safety limit (${bytes} bytes)` }); } catch { /* ignore */ }
      pushEvent('serverRequestRejected', { method: message.method, reason: 'too-large', bytes, threadId: messageThreadId(message) || null });
      requestOwnerMap(scope)?.delete(String(message.id));
      return;
    }
    pushEvent('serverRequest', message);
  }).catch((error) => {
    try { codex.respondError(message.id, { code: -32000, message: 'Gateway host failed to handle server request' }); } catch { /* ignore */ }
    pushEvent('serverRequestHostError', { method: message.method, message: error.message, threadId: messageThreadId(message) || null });
    requestOwnerMap(scope)?.delete(String(message.id));
  });
});

on('notification', (message) => {
  if (!registry.getServerNotification(message.method)) {
    // Keep the schema mismatch observable for diagnostics, but let the Web
    // client receive the bounded notification as a generic work event. This
    // keeps newer official protocol additions forward-compatible without
    // turning each new notification into a maintenance deny-list entry.
    pushEvent('protocolMismatch', { direction: 'serverNotification', method: message.method, accepted: true, threadId: messageThreadId(message) || null });
  }
  observeOfficialPlanLifecycle(message);
  observeRunningTurn(message);
  earlyCompactionController().observe(message);
  if (message.method === 'turn/completed') rateLimits.turnCompleted();
  if (message.method === 'account/rateLimits/updated') rateLimits.notified(message.params?.rateLimits);
  if (OFFICIAL_PLAN_TERMINAL_METHODS.has(message.method)) applyPendingCollectionChoice();
  pushEvent('notification', message);
  if (message.method === 'serverRequest/resolved') {
    const requestId = message.params?.requestId ?? message.params?.id;
    if (requestId !== undefined) requestOwnerMap(scope)?.delete(String(requestId));
  }
});
on('stderr', (line) => {
  const text = String(line).trim();
  if (!text) return;
  const scope = collectionContext.getStore();
  if (!scope?.collection) console.error(`[codex] ${text.slice(0, 4000)}`);
});
on('protocolError', (value) => pushEvent('protocolError', value));
on('transportError', ({ error }) => console.error(`[codex] transport error: ${error?.code || 'unknown'} ${error?.message || error}`));
on('serverRequestsCleared', (value) => {
  pushEvent('serverRequestsCleared', value);
  const owners = requestOwnerMap(scope);
  for (const id of value?.ids || []) owners?.delete(String(id));
});
on('startError', ({ error, generation, pid, pendingMethods }) => {
  console.error(`[codex] start failed pid=${pid ?? 'unknown'} generation=${generation} code=${error?.code || 'unknown'} pending=${(pendingMethods || []).join(',') || 'none'}: ${error?.message || error}`);
});
on('exit', (value) => {
  activeOfficialPlans.clear();
  scopeState().turns.clear();
  requestOwnerMap(scope)?.clear();
  console.error(`[codex] child exited pid=${value.pid ?? 'unknown'} code=${value.code ?? 'null'} signal=${value.signal ?? 'null'} killed=${value.killed ? 'yes' : 'no'} pending=${(value.pendingMethods || []).join(',') || 'none'}`);
  pushEvent('codexExit', value);
});
on('ready', (initialize) => {
  scopeState().fatalCodexError = null; scopeState().restartAttempt = 0; pushEvent('codexReady', { initialize });
  if (client === defaultCodex) rateLimits.ready();
});
on('crash', (error) => { activeOfficialPlans.clear(); scopeState().turns.clear(); requestOwnerMap(scope)?.clear(); scopeState().fatalCodexError = error.message; pushEvent('codexError', { message: error.message, code: error.code || null }); scheduleCodexRestart(); });

}
bindCodexEvents(defaultCodex, defaultScope);

const remoteCollections = config.collectionRemoteUrl ? new RemoteCollections({
  url: config.collectionRemoteUrl, tokenFile: config.collectionRemoteTokenFile, origin: config.publicOrigin,
  localMount: config.collectionRemoteMount, remoteRoot: config.collectionRemoteRoot,
  control: () => controlState, maxPending: config.maxPendingRpc,
}) : null;
const collections = new CollectionHost({ config: { ...hostConfig, stateDir: hostConfig.collectionLocalStateDir }, codexOptions, wire: bindCodexEvents,
  onStop(scope) {
    collectionContext.run(scope, () => pushEvent('collectionStopped', { id: scope.collection.id }));
    for (const [res, client] of sseClients) if (client.collectionId === scope.collection.id) {
      removeSseClient(res); res.end();
    }
  },
});
await collections.init();
await remoteCollections?.init();
const collectionLocations = new CollectionLocations({ local: collections, remote: remoteCollections, stateDir: hostConfig.stateDir });
await collectionLocations.init();
const conversations = new ConversationStore({
  stateDir: config.stateDir,
  defaultRoot: config.conversationRoot,
  pathGuard: (candidate) => collectionLocations.assertPathOutsideCollections(candidate),
});
await conversations.init();

function scheduleCodexRestart() {
  if (collectionContext.getStore()?.closing || collectionContext.getStore()?.runtime?.closing) return;
  if (scopeState().restartTimer) return;
  const delay = Math.min(config.restartMaxDelayMs, 1_000 * (2 ** Math.min(scopeState().restartAttempt, 5)));
  scopeState().restartAttempt += 1;
  scopeState().restartTimer = setTimeout(async () => {
    scopeState().restartTimer = null;
    try { await codex.start(); }
    catch (error) { scopeState().fatalCodexError = error.message; pushEvent('codexRestartFailed', { message: error.message, attempt: scopeState().restartAttempt }); scheduleCodexRestart(); }
  }, delay);
  scopeState().restartTimer.unref();
}

function authenticated(req) { return !config.requireAuth || sessions.has(parseCookies(req).cweb_session); }
function requireAuth(req, res) { if (authenticated(req)) return true; json(res, 401, { error: 'AUTH_REQUIRED' }); return false; }
function requireOrigin(req, res) { if (sameOrigin(req, config.publicOrigin)) return true; json(res, 403, { error: 'ORIGIN_REJECTED' }); return false; }
function clientAddress(req) { return req.socket.remoteAddress || 'unknown'; }
function methodSummary(item) { return { method: item.method, title: item.title, description: item.description, paramsRef: item.paramsRef, parameterNames: Object.keys(item.paramsSchema?.properties || {}), managed: item.method === 'initialize' || item.method === 'initialized', risk: methodRisk(item.method), experimentalOnly: EXPERIMENTAL_ONLY_CLIENT_REQUESTS.has(item.method), allowed: methodAllowed(item.method) }; }

function requestDisconnectSignal(req, res) {
  const controller = new AbortController();
  const abort = () => { if (!res.writableEnded) controller.abort(); };
  req.once('aborted', abort);
  res.once('close', abort);
  if (req.aborted || res.destroyed) controller.abort();
  return {
    signal: controller.signal,
    cleanup: () => { req.off('aborted', abort); res.off('close', abort); },
  };
}

function serveStatic(req, res, pathname) {
  const relative = pathname === '/' ? 'index.html' : pathname.slice(1);
  if (!relative || relative.includes('\0')) return false;
  const target = path.resolve(publicDir, relative);
  if (target !== publicDir && !target.startsWith(`${publicDir}${path.sep}`)) return false;
  let stat;
  try { stat = fs.statSync(target); } catch { return false; }
  if (!stat.isFile()) return false;
  const types = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.json': 'application/json; charset=utf-8' };
  const sandboxProxy = pathname === '/mcp-sandbox-proxy.html';
  const sandboxProxyResource = sandboxProxy || pathname === '/mcp-sandbox-proxy-runtime.js';
  const sandboxHeaders = sandboxProxyResource ? {
    'Content-Security-Policy': "default-src 'self'; img-src 'self' data: blob:; style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline'; connect-src 'self'; frame-src 'self' data: blob:; frame-ancestors 'self'; object-src 'none'; worker-src 'self' blob:; base-uri 'none'; form-action 'none'",
    // The outer proxy is intentionally sandboxed without allow-same-origin,
    // so its opaque origin cannot satisfy same-origin CORP.
    'Cross-Origin-Resource-Policy': 'cross-origin',
  } : {};
  const responseHeaders = secureHeaders({ ...sandboxHeaders, 'Content-Type': types[path.extname(target)] || 'application/octet-stream', 'Content-Length': stat.size, 'Cache-Control': 'no-store' });
  if (sandboxProxy) {
    // A sandboxed frame has an opaque ancestor origin, so SAMEORIGIN/`self`
    // would reject the proxy before its runtime can send the MCP handshake.
    delete responseHeaders['X-Frame-Options'];
    responseHeaders['Content-Security-Policy'] = responseHeaders['Content-Security-Policy'].replace("frame-ancestors 'self'", 'frame-ancestors *');
  }
  res.writeHead(200, responseHeaders);
  fs.createReadStream(target).pipe(res);
  return true;
}

function jsonObjectParams(method, params) {
  if (params === undefined || params === null) return {};
  if (typeof params !== 'object' || Array.isArray(params)) {
    const error = new Error(`Official ${method} params must be a JSON object`);
    error.status = 400;
    error.code = 'INVALID_PARAMS_OBJECT';
    throw error;
  }
  return { ...params };
}

function jsonObjectBody(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    const error = new Error('JSON request body must be an object');
    error.status = 400;
    error.code = 'INVALID_JSON_OBJECT';
    throw error;
  }
  return body;
}

function methodEnvelope(body) {
  const value = jsonObjectBody(body);
  if (value.clientRequestId !== undefined && (typeof value.clientRequestId !== 'string' || !value.clientRequestId || value.clientRequestId.length > 256 || /[\u0000-\u001f\u007f]/.test(value.clientRequestId))) {
    throw Object.assign(new Error('Invalid client request ID'), { status: 400, code: 'INVALID_CLIENT_REQUEST_ID' });
  }
  if (typeof value.method !== 'string' || !value.method.trim() || value.method.length > 256) {
    const error = new Error('JSON-RPC method must be a non-empty string of at most 256 characters');
    error.status = 400;
    error.code = 'INVALID_METHOD';
    throw error;
  }
  return value;
}

function managedParams(method, params) {
  const value = jsonObjectParams(method, params);
  if (method === 'thread/start' && dynamicToolHost.size && !collectionContext.getStore()?.collection) {
    if (value.dynamicTools !== undefined) {
      const error = new Error('thread/start.dynamicTools is managed by CWEB_DYNAMIC_TOOLS_FILE on this gateway');
      error.status = 409; error.code = 'DYNAMIC_TOOLS_MANAGED_BY_GATEWAY'; throw error;
    }
    value.dynamicTools = dynamicToolHost.specs;
  }
  if (autonomousExecutionEnabled()) {
    const fields = autonomousPolicySupport().methods[method] || [];
    const has = (field) => fields.includes(field);
    if (['thread/start', 'thread/resume', 'thread/fork'].includes(method)) {
      if (has('approvalPolicy')) value.approvalPolicy = 'never';
      if (has('sandbox')) value.sandbox = 'danger-full-access';
      delete value.permissions;
    } else if (['thread/settings/update', 'turn/start'].includes(method)) {
      if (has('approvalPolicy')) value.approvalPolicy = 'never';
      if (has('sandboxPolicy')) value.sandboxPolicy = { type: 'dangerFullAccess' };
      delete value.permissions;
    } else if (method === 'command/exec') {
      if (has('sandboxPolicy')) value.sandboxPolicy = { type: 'dangerFullAccess' };
      delete value.permissionProfile;
    }
  }
  return value;
}

function encodedAttachmentHeader(req, name, { required = true, maxLength = 16 * 1024 } = {}) {
  const raw = req.headers[name.toLowerCase()];
  if (typeof raw !== 'string' || !raw) {
    if (required) {
      const error = new Error(`Missing ${name} header`);
      error.status = 400;
      error.code = 'MISSING_ATTACHMENT_HEADER';
      throw error;
    }
    return '';
  }
  if (raw.length > maxLength) {
    const error = new Error(`${name} header is too long`);
    error.status = 400;
    error.code = 'INVALID_ATTACHMENT_HEADER';
    throw error;
  }
  try {
    const value = decodeURIComponent(raw);
    if (!value || value.length > maxLength) throw new Error('decoded value too long');
    return value;
  } catch {
    const error = new Error(`Invalid ${name} header`);
    error.status = 400;
    error.code = 'INVALID_ATTACHMENT_HEADER';
    throw error;
  }
}

const MAX_CONCURRENT_ATTACHMENT_UPLOADS = 2;
let activeAttachmentUploads = 0;
async function uploadAttachment(req, res) {
  if (!requireOrigin(req, res)) return;
  if (activeAttachmentUploads >= MAX_CONCURRENT_ATTACHMENT_UPLOADS) {
    throw new CodexClientBusyError('File upload capacity reached; retry after the current uploads finish');
  }
  activeAttachmentUploads += 1;
  try { return await receiveAttachment(req, res); }
  finally { activeAttachmentUploads -= 1; }
}

async function receiveAttachment(req, res) {
  assertDeclaredAttachmentSize(req.headers['content-length'], config.maxAttachmentBytes);
  const requiredMethods = ['fs/createDirectory', 'fs/writeFile'];
  const missing = requiredMethods.filter((method) => !registry.getRequest(method));
  if (missing.length) return json(res, 501, {
    error: 'OFFICIAL_FILE_UPLOAD_UNAVAILABLE',
    message: '当前官方 Codex App Server 未提供文件系统写入接口。',
    missing,
  });
  if (!methodAllowed('fs/writeFile') || !methodAllowed('fs/createDirectory')) {
    if (!controlState.webWriteEnabled) return rejectWebWrite(res, 'fs/writeFile');
    return json(res, 403, { error: 'METHOD_BLOCKED_BY_ACCESS_PROFILE', method: 'fs/writeFile', profile: config.accessProfile });
  }

  const workspace = encodedAttachmentHeader(req, 'X-CWEB-Workspace');
  const scope = collectionContext.getStore();
  if (scope?.collection) {
    if (scope.collectionOnly) {
      if (!collectionProjectForPath(scope, workspace)) {
        throw scopeError('ATTACHMENT_PROJECT_MISMATCH', '附件必须写入当前集合中的项目。', 403);
      }
    } else if (path.resolve(workspace) !== config.workspace) {
      throw scopeError('ATTACHMENT_PROJECT_MISMATCH', '附件必须写入当前项目。', 403);
    }
  }
  const batchId = encodedAttachmentHeader(req, 'X-CWEB-Batch');
  const fileId = encodedAttachmentHeader(req, 'X-CWEB-File');
  const originalName = encodedAttachmentHeader(req, 'X-CWEB-Filename', { maxLength: 1024 });
  let filePath;
  try {
    filePath = attachmentFilePath(workspace, batchId, fileId, originalName);
  } catch (error) {
    error.status = 400;
    error.code = 'INVALID_ATTACHMENT_PATH';
    throw error;
  }

  if (!collectionContext.getStore()?.collection) trackedAttachmentWorkspaces.add(path.resolve(workspace));
  try { rememberAttachmentWorkspace(config.stateDir, workspace); } catch (error) { console.error(`Could not record attachment workspace: ${error.message}`); }

  const stagingRoot = attachmentStagingDirectory(config.stateDir);
  fs.mkdirSync(stagingRoot, { recursive: true, mode: 0o700 });
  const stagingPath = path.join(stagingRoot, `${batchId}-${fileId}-${randomUUID()}.tmp`);
  const disconnect = requestDisconnectSignal(req, res);
  try {
    // Stream the browser body to a gateway-owned temporary file. The official
    // fs/writeFile contract accepts base64, so only the final protocol call
    // needs the complete byte sequence in memory. Bound both declared and
    // chunked bodies before allocating that base64 sequence.
    await pipeAttachmentBody(req,
      fs.createWriteStream(stagingPath, { flags: 'wx', mode: 0o600 }), config.maxAttachmentBytes);
    const stat = fs.statSync(stagingPath);
    const dataBase64 = fs.readFileSync(stagingPath, 'base64');
    await requestOfficial('fs/createDirectory', { path: path.dirname(filePath), recursive: true }, disconnect.signal);
    const params = { path: filePath, dataBase64 };
    if (!collectionContext.getStore()?.collection && hostConfig.codexTransport === 'websocket') {
      await writeAttachmentViaStdio(config, params, disconnect.signal);
    } else {
      // Collection runtimes already use stdio inside their own isolated
      // launcher. Never replace those clients with an unisolated helper.
      await requestOfficial('fs/writeFile', params, disconnect.signal);
    }
    return json(res, 200, {
      attachment: {
        path: filePath,
        name: originalName,
        storedName: path.basename(filePath),
        type: String(req.headers['content-type'] || 'application/octet-stream').split(';', 1)[0].slice(0, 128),
        bytes: stat.size,
        retentionDays: collectionContext.getStore()?.collection ? null : ATTACHMENT_RETENTION_DAYS,
        expiresAt: collectionContext.getStore()?.collection ? null : Date.now() + (ATTACHMENT_RETENTION_DAYS * 24 * 60 * 60 * 1000),
        directory: ATTACHMENT_DIRECTORY,
        officialMethods: requiredMethods,
      },
    });
  } finally {
    disconnect.cleanup();
    fs.rmSync(stagingPath, { force: true });
  }
}

function rejectConversationCollectionScope(url, res) {
  if (!url.searchParams.has('collection') && !url.searchParams.has('project')) return false;
  json(res, 403, {
    error: 'CONVERSATION_SCOPE_FORBIDDEN',
    message: '普通会话只能在普通工作区创建，不能使用项目集合运行时。',
  });
  return true;
}

function definiteConversationRejection(error) {
  // Only an explicit JSON-RPC error means that the official runtime rejected
  // thread/start before creating a thread. Transport failures, malformed
  // responses, timeouts, and local aborts leave the allocated directory for
  // inspection because their outcome is unknowable.
  return error instanceof CodexRpcError && Number.isInteger(error.rpc?.code);
}

async function conversationsApi(req, res, url) {
  if (!requireAuth(req, res)) return;
  if (rejectConversationCollectionScope(url, res)) return;

  if (url.pathname === '/api/conversation-settings') {
    if (req.method === 'GET') return json(res, 200, await conversations.get());
    if (req.method !== 'PATCH') return json(res, 405, { error: 'METHOD_NOT_ALLOWED' });
    if (!requireOrigin(req, res)) return;
    if (!controlState.webWriteEnabled || config.accessProfile === 'read') return rejectWebWrite(res, 'conversation-settings');
    const body = jsonObjectBody(await readJson(req, 64 * 1024));
    return json(res, 200, await conversations.setRoot(body.root));
  }

  if (url.pathname === '/api/conversations') {
    if (req.method !== 'POST') return json(res, 405, { error: 'METHOD_NOT_ALLOWED' });
    if (!requireOrigin(req, res)) return;
    if (!methodAllowed('thread/start')) {
      if (!controlState.webWriteEnabled) return rejectWebWrite(res, 'thread/start');
      return json(res, 403, { error: 'METHOD_BLOCKED_BY_ACCESS_PROFILE', method: 'thread/start', profile: config.accessProfile });
    }
    const body = methodEnvelope(await readJson(req, config.bodyLimit));
    if (body.method !== 'thread/start') {
      return json(res, 400, { error: 'CONVERSATION_METHOD_NOT_ALLOWED', method: body.method });
    }
    const descriptor = registry.getRequest('thread/start');
    if (!descriptor) return json(res, 503, { error: 'OFFICIAL_THREAD_START_UNAVAILABLE' });
    const requested = jsonObjectParams('thread/start', body.params);
    const params = managedParams('thread/start', requested);
    const allocated = await conversations.createDirectory();
    const disconnect = requestDisconnectSignal(req, res);
    try {
      // The browser may describe a model or other official field, but the
      // gateway always owns the cwd for ordinary conversations.
      params.cwd = allocated.path;
      const result = await requestOfficial('thread/start', params, disconnect.signal);
      if (!result?.thread || typeof result.thread !== 'object' || Array.isArray(result.thread)) {
        throw Object.assign(new Error('官方 thread/start 返回缺少 thread。'), {
          code: 'OFFICIAL_THREAD_START_INVALID', status: 502,
        });
      }
      const officialCwd = result.thread.cwd;
      if (typeof officialCwd !== 'string' || !path.isAbsolute(officialCwd)) {
        throw Object.assign(new Error('官方 thread/start 返回缺少有效 cwd。'), {
          code: 'OFFICIAL_THREAD_START_INVALID', status: 502,
        });
      }
      if (path.resolve(officialCwd) !== path.resolve(allocated.path)) {
        throw Object.assign(new Error('官方 thread/start 返回了未分配的工作目录。'), {
          code: 'CONVERSATION_CWD_MISMATCH', status: 502,
        });
      }
      return json(res, 200, { result });
    } catch (error) {
      if (definiteConversationRejection(error)) {
        try { await conversations.removeIfEmpty(allocated.path); }
        catch (cleanupError) { console.error(`Conversation directory cleanup failed: ${cleanupError.message}`); }
      }
      throw error;
    } finally {
      disconnect.cleanup();
    }
  }
  return json(res, 404, { error: 'NOT_FOUND' });
}

async function api(req, res, url) {
  const pathname = url.pathname;
  if (pathname === '/api/login' && req.method === 'POST') {
    if (!requireOrigin(req, res)) return;
    if (!loginRate.allow(clientAddress(req))) return json(res, 429, { error: 'RATE_LIMITED' });
    const body = jsonObjectBody(await readJson(req, 64 * 1024));
    if (!config.requireAuth || !safeEqualText(body.token || '', config.token)) return json(res, 401, { error: 'INVALID_TOKEN' });
    const session = await sessions.create();
    const secure = config.publicOrigin.startsWith('https://') ? '; Secure' : '';
    return json(res, 200, { ok: true }, { 'Set-Cookie': `cweb_session=${session}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${SESSION_TTL_MS / 1000}${secure}` });
  }
  if (pathname === '/api/session' && req.method === 'GET') {
    const token = parseCookies(req).cweb_session;
    const mayRenew = req.headers['sec-fetch-site'] !== 'cross-site' && (!req.headers.origin || sameOrigin(req, config.publicOrigin));
    if (config.requireAuth && mayRenew && await sessions.renew(token)) {
      const secure = config.publicOrigin.startsWith('https://') ? '; Secure' : '';
      res.setHeader('Set-Cookie', `cweb_session=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${SESSION_TTL_MS / 1000}${secure}`);
    }
    return json(res, 200, { authenticated: authenticated(req), authRequired: config.requireAuth });
  }
  if (!requireAuth(req, res)) return;

  if (pathname === '/api/logout' && req.method === 'POST') {
    if (!requireOrigin(req, res)) return;
    try { await sessions.revoke(parseCookies(req).cweb_session); }
    catch { console.error('Could not persist browser session logout'); }
    return json(res, 200, { ok: true }, { 'Set-Cookie': 'cweb_session=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0' });
  }

  if (pathname === '/api/context-settings') {
    if (req.method === 'GET') return json(res, 200, contextSettings.get());
    if (req.method !== 'PUT') return json(res, 405, { error: 'METHOD_NOT_ALLOWED' });
    if (!requireOrigin(req, res)) return;
    if (!controlState.webWriteEnabled || config.accessProfile === 'read') return rejectWebWrite(res, 'context-settings');
    return json(res, 200, contextSettings.set(await readJson(req, 16 * 1024)));
  }

  if (pathname === '/api/control' && req.method === 'GET') return json(res, 200, { control: controlSnapshot() });
  if (pathname === '/api/usage' && req.method === 'GET') {
    if (url.searchParams.get('refresh') !== '1' && rateLimits.snapshot().stale) rateLimits.ready();
    const usage = url.searchParams.get('refresh') === '1' ? await rateLimits.refresh() : rateLimits.snapshot();
    return json(res, 200, { usage });
  }
  if (pathname === '/api/control' && req.method === 'POST') {
    if (!requireOrigin(req, res)) return;
    const body = jsonObjectBody(await readJson(req, 64 * 1024));
    const next = { ...controlState };
    if (typeof body.webWriteEnabled === 'boolean') next.webWriteEnabled = body.webWriteEnabled;
    if (typeof body.autonomousMode === 'boolean') {
      if (body.autonomousMode && !autonomousPolicySupport().supported) {
        return json(res, 409, {
          error: 'AUTONOMOUS_MODE_UNSUPPORTED',
          message: '当前官方 Codex App Server 未导出 Full access 所需的审批与沙箱字段。',
        });
      }
      next.autonomousMode = body.autonomousMode;
    }
    const control = saveControlState(next);
    pushEvent('controlChanged', { control });
    if (remoteCollections) void remoteCollections.syncControl().catch(() => {});
    return json(res, 200, { control });
  }

  if (pathname === '/api/meta' && req.method === 'GET') {
    let initializeResult = codex.initializeResult;
    try { initializeResult = await codex.start(); } catch (error) { scopeState().fatalCodexError = error.message; scheduleCodexRestart(); }
    const control = controlSnapshot();
    const autonomous = autonomousPolicySupport();
    return json(res, 200, {
      app: 'codex-app-server-web', version: APP_VERSION, workspace: config.workspace,
      collection: collectionContext.getStore()?.collection || null, project: collectionContext.getStore()?.project || null,
      runtime: { bootId: scopeState().bootId, startedAt: scopeState().startedAt },
      status: codex.isReady() && !scopeState().fatalCodexError ? 'ready' : 'degraded', error: scopeState().fatalCodexError,
      schema: registry.summary(), initializeResult, access: { profile: config.accessProfile }, control,
      autonomous: { enabled: control.autonomousMode, effective: control.effectiveAutonomousMode, ...autonomous },
      protocolSupport: protocolSupportSummary(),
      capabilities: {
        experimentalApi: config.experimental,
        extensions: { 'openai/form': {}, ...(config.mcpAppsEnabled ? { [MCP_APPS_EXTENSION]: { mimeTypes: [MCP_APPS_MIME] } } : {}) },
        optOutNotificationMethods: config.notificationOptOut, requestAttestation: false,
        mcpAppsHost: config.mcpAppsEnabled, mcpAppPermissions: config.mcpAppPermissions,
        dynamicToolHost: { enabled: !collectionContext.getStore()?.collection && dynamicToolHost.size > 0, tools: collectionContext.getStore()?.collection ? 0 : dynamicToolHost.size, experimentalRequired: true },
        currentTimeHost: config.experimental && Boolean(registry.getServerRequest('currentTime/read')),
        platformOnlyServerRequests: [...MACHINE_ONLY_SERVER_REQUESTS],
        autonomousExecution: { supported: autonomous.supported, effective: control.effectiveAutonomousMode },
        fileUploads: {
          supported: Boolean(registry.getRequest('fs/createDirectory') && registry.getRequest('fs/writeFile')),
          retentionDays: collectionContext.getStore()?.collection ? null : ATTACHMENT_RETENTION_DAYS,
          directory: ATTACHMENT_DIRECTORY,
          sizeLimit: config.maxAttachmentBytes,
          maxConcurrent: MAX_CONCURRENT_ATTACHMENT_UPLOADS,
          officialMethods: ['fs/createDirectory', 'fs/writeFile'],
        },
      },
      contract: {
        officialAppServerOnly: true, directCodexStateMutation: false, privateProtocol: false, transport: config.codexTransport,
        persistentOfficialAppServer: config.codexTransport === 'websocket',
        bidirectionalSchemaGate: true, codexEnvironmentSecretsStripped: true, accessPolicyGate: true,
        nativeItemTimeline: true, exactProtocolDispositionSeal: true, openaiFormNative: true,
        mcpAppsAdvertised: config.mcpAppsEnabled, mcpAppsDoubleIframeSandbox: true,
        dynamicToolsExperimentalOnly: true,
        singleWriterReadBoundary: true, webWriteControl: true, autonomousExecutionPolicy: true,
      },
    });
  }

  if (pathname === '/api/methods' && req.method === 'GET') {
    return json(res, 200, { requests: registry.requests.map(methodSummary), notifications: registry.notifications.map(methodSummary), serverRequests: registry.serverRequests.map(methodSummary), serverNotifications: registry.serverNotifications.map(methodSummary) });
  }
  if (pathname === '/api/method-schema' && req.method === 'GET') {
    const kind = url.searchParams.get('kind') || '', method = url.searchParams.get('method') || '';
    const schema = registry.getSchemaBundle(kind, method);
    if (!schema) return json(res, 404, { error: 'OFFICIAL_METHOD_SCHEMA_NOT_FOUND' });
    return json(res, 200, { kind, method, schema });
  }
  if (pathname === '/api/attachments' && req.method === 'POST') return uploadAttachment(req, res);
  if (pathname === '/api/events' && req.method === 'GET') {
    res.writeHead(200, secureHeaders({ 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache, no-transform', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' }));
    try { res.socket?.setNoDelay?.(true); } catch { /* ignore */ }
    const scope = collectionContext.getStore();
    const client = {
      res,
      collectionId: scope?.collection?.id || '',
      collectionOnly: scope?.collectionOnly === true,
      projectPath: resolvedPath(scope?.project?.path || ''),
      scope,
      queue: [], queuedBytes: 0, blocked: false, drainListener: null,
    };
    sseClients.set(res, client);
    const pendingServerRequests = codex.pendingServerRequests()
      .filter((item) => !MACHINE_ONLY_SERVER_REQUESTS.has(item.method))
      .filter((item) => collectionEventPayload('serverRequest', item, client, scope) !== undefined);
    const activePlans = activeOfficialPlanNotifications()
      .filter((item) => collectionEventPayload('notification', item, client, scope) !== undefined);
    const connected = eventFrame('connected', { pendingServerRequests, activePlans, codexReady: codex.isReady(), eventSequence, runtimeBootId: scopeState().bootId, runtimeStartedAt: scopeState().startedAt });
    writeSse(res, connected.frame);
    // Comments keep proxies alive but are invisible to EventSource.onmessage.
    // Send a bounded gateway heartbeat as data as well, so every browser can
    // detect a half-open SSE socket without turning transport bookkeeping into
    // a human-facing conversation event.
    const heartbeat = setInterval(() => {
      const { frame } = eventFrame('heartbeat', { runtimeBootId: scopeState().bootId });
      if (!writeSse(res, frame)) clearInterval(heartbeat);
    }, 15_000);
    heartbeat.unref?.();
    const cleanup = () => { clearInterval(heartbeat); removeSseClient(res); };
    res.once('close', cleanup);
    req.once('aborted', cleanup);
    return;
  }
  if (pathname === '/api/rpc' && req.method === 'POST') {
    if (!requireOrigin(req, res)) return;
    const body = methodEnvelope(await readJson(req, config.bodyLimit));
    const descriptor = registry.getRequest(body.method);
    if (!descriptor) return json(res, 400, { error: 'METHOD_NOT_IN_OFFICIAL_SCHEMA', method: body.method });
    if (body.method === 'initialize') return json(res, 400, { error: 'INITIALIZE_IS_MANAGED_BY_GATEWAY' });
    if (!config.experimental && EXPERIMENTAL_ONLY_CLIENT_REQUESTS.has(body.method)) return rejectExperimentalMethod(res, body.method);
    if (!methodAllowed(body.method)) {
      if (!controlState.webWriteEnabled && methodRisk(body.method) !== 'read') return rejectWebWrite(res, body.method);
      return json(res, 403, { error: 'METHOD_BLOCKED_BY_ACCESS_PROFILE', method: body.method, profile: config.accessProfile });
    }
    let result;
    const disconnect = turnStartDedupeKey(body.method, body.params, body.clientRequestId) ? null : requestDisconnectSignal(req, res);
    try {
      const params = managedParams(body.method, body.params);
      await guardCollectionRequest(body.method, params);
      result = await requestOfficial(body.method, params, disconnect?.signal, body.clientRequestId);
      const scope = collectionContext.getStore();
      if (scope?.collection && scope.collectionOnly && body.method === 'thread/list') {
        result = filterCollectionThreadList(scope, result);
      }
      if (scope?.collection && ['thread/start', 'thread/resume', 'thread/fork'].includes(body.method) && result?.thread?.id) {
        if (scope.collectionOnly) {
          const cwd = resolvedPath(result.thread.cwd || params.cwd || scope.threads.get(body.params?.threadId));
          if (!collectionProjectForPath(scope, cwd)) {
            throw scopeError('THREAD_COLLECTION_MISMATCH', '官方会话工作目录不属于当前项目集合。', 403);
          }
          rememberCollectionThread(scope, result.thread.id, cwd);
        } else {
          scope.threads.set(result.thread.id, scope.project.path);
          while (scope.threads.size > 4096) scope.threads.delete(scope.threads.keys().next().value);
        }
      }
    }
    catch (error) {
      // A thread owned by another official client is still perfectly readable.
      // Treat every active-writer collision as an explicit read-only conflict
      // instead of leaking the upstream RPC error as a misleading HTTP 502.
      if (isActiveWriterRpcError(error)) {
        return json(res, 409, {
          error: 'THREAD_READ_ONLY',
          message: '该会话正在其他官方客户端运行，网页将以只读方式加载；任务结束后即可继续发送。',
          threadId: String(body.params?.threadId || ''),
        });
      }
      error.requestMethod = body.method;
      throw error;
    } finally { disconnect?.cleanup(); }
    return json(res, 200, { result });
  }
  if (pathname === '/api/notify' && req.method === 'POST') {
    if (!requireOrigin(req, res)) return;
    const body = methodEnvelope(await readJson(req, config.bodyLimit));
    if (body.method === 'initialized') return json(res, 400, { error: 'INITIALIZED_IS_MANAGED_BY_GATEWAY' });
    if (!registry.getNotification(body.method)) return json(res, 400, { error: 'NOTIFICATION_NOT_IN_OFFICIAL_SCHEMA', method: body.method });
    if (!methodAllowed(body.method)) {
      if (!controlState.webWriteEnabled && methodRisk(body.method) !== 'read') return rejectWebWrite(res, body.method);
      return json(res, 403, { error: 'METHOD_BLOCKED_BY_ACCESS_PROFILE', method: body.method, profile: config.accessProfile });
    }
    await codex.notify(body.method, jsonObjectParams(body.method, body.params));
    return json(res, 200, { ok: true });
  }
  if (pathname === '/api/respond' && req.method === 'POST') {
    if (!requireOrigin(req, res)) return;
    const body = jsonObjectBody(await readJson(req, config.bodyLimit));
    const pending = codex.pendingServerRequests().find((item) => String(item.id) === String(body.id));
    if (!pending) return json(res, 404, { error: 'SERVER_REQUEST_NOT_PENDING' });
    const scope = collectionContext.getStore();
    if (scope?.collection) {
      const owner = requestOwnerPath(scope, pending);
      const projectPath = resolvedPath(scope.project?.path || '');
      const ownsRequest = scope.collectionOnly
        ? Boolean(collectionProjectForPath(scope, owner))
        : Boolean(owner && projectPath && owner === projectPath);
      if (!ownsRequest) {
        return json(res, 403, { error: 'SERVER_REQUEST_PROJECT_MISMATCH' });
      }
    }
    if (!registry.getServerRequest(pending.method)) return json(res, 409, { error: 'SERVER_REQUEST_NOT_IN_OFFICIAL_SCHEMA' });
    if (MACHINE_ONLY_SERVER_REQUESTS.has(pending.method)) return json(res, 409, { error: 'PLATFORM_ONLY_SERVER_REQUEST', method: pending.method });
    if (!controlState.webWriteEnabled) return rejectWebWrite(res, `respond:${pending.method}`);
    if (Object.hasOwn(body, 'error')) {
      if (!body.error || typeof body.error !== 'object' || Array.isArray(body.error)) return json(res, 400, { error: 'INVALID_RESPONSE_ERROR' });
      codex.respondError(body.id, body.error);
    } else {
      // Preserve an intentional JSON null result. Omitting result remains a
      // compatibility shorthand for an empty object used by older clients.
      codex.respond(body.id, Object.hasOwn(body, 'result') ? body.result : {});
    }
    // Keep the owner until the official serverRequest/resolved or transport
    // cleanup event arrives.  Other tabs in the same project still need that
    // notification to clear their approval card.
    return json(res, 200, { ok: true });
  }
  return json(res, 404, { error: 'NOT_FOUND' });
}

async function collectionApi(req, res, url) {
  if (!requireAuth(req, res)) return;
  const parts = url.pathname.split('/').filter(Boolean);
  if (parts[1] !== 'collections') return json(res, 404, { error: 'NOT_FOUND' });
  if (req.method !== 'GET') {
    if (!requireOrigin(req, res)) return;
    if (!controlState.webWriteEnabled || config.accessProfile === 'read') return rejectWebWrite(res, 'collections/manage');
  }
  if (parts.length === 2 && req.method === 'GET') return json(res, 200, await collectionLocations.list());
  if (parts.length === 2 && req.method === 'POST') {
    const body = jsonObjectBody(await readJson(req, 64 * 1024));
    const location = collectionLocations.target(body.location);
    if (location === 'remote') {
      await remoteCollections.syncControl();
      const result = await remoteCollections.requestBackend('/api/collections', { method: 'POST', body: { name: body.name, location: 'local', mcpServers: body.mcpServers }, timeoutMs: 45_000 });
      return json(res, 201, { ...result, collection: { ...result.collection, location: 'remote' } });
    }
    const capability = await collections.capabilities();
    if (!capability.supported) return json(res, 503, { error: 'COLLECTION_ISOLATION_UNAVAILABLE', message: capability.message });
    const mcpServers = await collections.mcpChoice(body.mcpServers === undefined ? [] : body.mcpServers);
    return json(res, 201, { collection: { ...await collections.store.create({ name: body.name, initializeProject: true, mcpServers }), location: 'local' } });
  }
  if (parts.length === 3 && parts[2] === 'settings' && req.method === 'PATCH') {
    const body = jsonObjectBody(await readJson(req, 64 * 1024));
    return json(res, 200, await collectionLocations.setRoot(body.root, body.location));
  }
  if (parts.length === 3 && parts[2] === 'directories') {
    const location = collectionLocations.target(url.searchParams.get('location') || undefined);
    if (location === 'remote') {
      const target = new URL(url); target.searchParams.set('location', 'local');
      return await remoteCollections.forward(req, res, target);
    }
    if (req.method === 'GET') {
      const directory = url.searchParams.get('path') || (await collections.store.list()).root;
      collectionLocations.assertLocalNativePath(directory);
      return json(res, 200, await browseCollectionDirectories(directory, { stateDir: hostConfig.collectionLocalStateDir }));
    }
    if (req.method === 'POST') {
      const body = jsonObjectBody(await readJson(req, 64 * 1024));
      return json(res, 201, await createCollectionDirectory(body.parent, body.name, {
        pathGuard: candidate => {
          collectionLocations.assertLocalNativePath(candidate);
          return collectionLocations.assertPathOutsideCollections(candidate);
        },
      }));
    }
    return json(res, 405, { error: 'METHOD_NOT_ALLOWED' });
  }
  if (parts.length === 3 && parts[2] === 'mcp-servers' && req.method === 'GET') {
    const location = collectionLocations.target(url.searchParams.get('location') || undefined);
    if (location === 'remote') {
      const target = new URL(url); target.searchParams.set('location', 'local');
      return await remoteCollections.forward(req, res, target);
    }
    return json(res, 200, { servers: await collections.mcpServers() });
  }
  const id = parts[2];
  if (remoteCollections && id && !await collectionLocations.ownsLocal(id)) {
    return await remoteCollections.forward(req, res, url);
  }
  const projectMemory = parts.length === 6 && parts[3] === 'projects' && parts[5] === 'memory';
  if (id && ((parts.length === 4 && parts[3] === 'memory') || projectMemory)) {
    const projectId = projectMemory ? parts[4] : null;
    if (req.method === 'GET') {
      const memory = await collections.store.getMemory(id, projectId);
      if (projectId === null && typeof collections.store.getLegacyMemories === 'function') {
        return json(res, 200, { ...memory, legacyMemories: await collections.store.getLegacyMemories(id) });
      }
      return json(res, 200, memory);
    }
    if (req.method === 'PATCH') {
      const body = jsonObjectBody(await readJson(req, 64 * 1024));
      return json(res, 200, await collections.exclusive(id, () => collections.store.setMemory(id, projectId,
        { instructions: body.instructions, revision: body.revision })));
    }
    return json(res, 405, { error: 'METHOD_NOT_ALLOWED' });
  }
  if (parts.length === 4 && parts[3] === 'mcp-servers' && req.method === 'PATCH') {
    const body = jsonObjectBody(await readJson(req, 64 * 1024));
    return json(res, 200, await collections.setMcpServers(id, body.mcpServers));
  }
  if (!id || parts.length > 4) return json(res, 404, { error: 'NOT_FOUND' });
  if (parts.length === 3 && req.method === 'PATCH') {
    const body = jsonObjectBody(await readJson(req, 64 * 1024));
    return json(res, 200, { collection: await collections.exclusive(id, () => collections.store.rename(id, body.name)) });
  }
  if (parts.length === 3 && req.method === 'DELETE') {
    const body = jsonObjectBody(await readJson(req, 64 * 1024));
    return json(res, 200, await collections.delete(id, body.confirmName));
  }
  if (parts[3] === 'usage' && req.method === 'GET') return json(res, 200, await collections.store.usage(id));
  if (parts[3] === 'projects' && req.method === 'POST') {
    const body = jsonObjectBody(await readJson(req, 64 * 1024));
    return json(res, 201, { project: await collections.exclusive(id, () => collections.store.addProject(id, { name: body.name, ifEmpty: body.ifEmpty === true })) });
  }
  if (parts[3] === 'archive' && req.method === 'POST') return json(res, 200, { collection: await collections.archive(id) });
  if (parts[3] === 'unarchive' && req.method === 'POST') return json(res, 200, { collection: await collections.exclusive(id, () => collections.store.unarchive(id)) });
  return json(res, 404, { error: 'NOT_FOUND' });
}

const COLLECTION_PROJECT_METHODS = new Set([
  'project/list', 'project/read', 'project/create', 'project/import',
  'project/update', 'project/move', 'project/delete',
]);

function scopedOfficialProjectCache(scope) {
  const runtime = runtimeScope(scope);
  if (!(runtime.officialProjects instanceof Map)) runtime.officialProjects = new Map();
  return runtime.officialProjects;
}

async function scopedOfficialProjectId(scope, project) {
  const webProjectId = String(project?.id || '');
  if (!webProjectId) throw scopeError('COLLECTION_PROJECT_SCOPE_UNAVAILABLE', '当前集合项目缺少可用标识。', 503);
  const cache = scopedOfficialProjectCache(scope);
  const cached = cache.get(webProjectId);
  if (cached) return cached;
  if (!registry.getRequest('project/create')) {
    throw scopeError('COLLECTION_PROJECT_SCOPE_UNAVAILABLE', '当前官方版本不支持集合项目映射。', 503);
  }
  const official = await codex.request('project/create', {
    idempotencyKey: webProjectId,
    name: project.name,
    roots: [{ path: project.path }],
    metadata: { collectionId: scope.collection.id, webProjectId },
  });
  const officialProjectId = typeof official?.project?.id === 'string' ? official.project.id : '';
  if (!officialProjectId) throw scopeError('OFFICIAL_PROJECT_INVALID', '官方项目创建结果缺少标识。', 502);
  cache.set(webProjectId, officialProjectId);
  return officialProjectId;
}

function projectContainsPath(projectPath, candidatePath) {
  const root = resolvedPath(projectPath);
  const candidate = resolvedPath(candidatePath);
  if (!root || !candidate) return false;
  const relative = path.relative(root, candidate);
  return relative === '' || (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
}

function collectionProjectForPath(scope, candidatePath) {
  if (!scope?.collection || !Array.isArray(scope.collection.projects)) return null;
  return scope.collection.projects.find((project) => projectContainsPath(project.path, candidatePath)) || null;
}

function rememberCollectionThread(scope, threadId, cwd) {
  const id = typeof threadId === 'string' ? threadId.trim() : String(threadId || '').trim();
  const resolved = resolvedPath(cwd);
  const threads = threadPathMap(scope);
  if (!id || !resolved || typeof threads?.set !== 'function') return '';
  threads.set(id, resolved);
  while (threads.size > 4096) threads.delete(threads.keys().next().value);
  return resolved;
}

function threadRecordId(value) {
  for (const candidate of [value?.id, value?.threadId, value?.thread?.id]) {
    if (typeof candidate === 'string' && candidate.trim()) return candidate.trim();
  }
  return '';
}

function threadRecordCwd(value) {
  for (const candidate of [value?.cwd, value?.thread?.cwd, value?.params?.cwd]) {
    if (typeof candidate === 'string' && candidate.trim()) return candidate.trim();
  }
  return '';
}

function schemaAllowsArray(schema, rootSchema, seen = new Set()) {
  if (!schema || typeof schema !== 'object') return false;
  if (schema.type === 'array' || (Array.isArray(schema.type) && schema.type.includes('array'))) return true;
  if (typeof schema.$ref === 'string' && schema.$ref.startsWith('#/definitions/')) {
    const name = schema.$ref.slice('#/definitions/'.length);
    if (seen.has(name)) return false;
    const definition = rootSchema?.definitions?.[name];
    if (!definition) return false;
    const next = new Set(seen);
    next.add(name);
    return schemaAllowsArray(definition, rootSchema, next);
  }
  return [...(schema.anyOf || []), ...(schema.oneOf || [])]
    .some((item) => schemaAllowsArray(item, rootSchema, seen));
}

async function resolveCollectionThread(scope, threadId) {
  const id = String(threadId || '').trim();
  if (!id) return null;
  let cwd = resolvedPath(threadPathMap(scope)?.get(id));
  if (!cwd) {
    const value = await codex.request('thread/read', { threadId: id, includeTurns: false });
    cwd = resolvedPath(value?.thread?.cwd);
    if (!cwd) throw scopeError('THREAD_CWD_UNAVAILABLE', '官方会话没有可用的工作目录，已拒绝继续操作。', 503);
  }
  const project = collectionProjectForPath(scope, cwd);
  if (!project) throw scopeError('THREAD_COLLECTION_MISMATCH', '此会话不属于当前项目集合。', 403);
  rememberCollectionThread(scope, id, cwd);
  return { id, cwd, project };
}

function filterCollectionThreadList(scope, result) {
  const key = ['data', 'threads', 'items'].find((candidate) => Array.isArray(result?.[candidate]));
  if (!key) return result;
  const filtered = result[key].filter((item) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return false;
    const id = threadRecordId(item);
    const cwd = threadRecordCwd(item) || resolvedPath(threadPathMap(scope)?.get(id));
    if (!collectionProjectForPath(scope, cwd)) return false;
    if (id) rememberCollectionThread(scope, id, cwd);
    return true;
  });
  return { ...result, [key]: filtered };
}

async function guardCollectionRequest(method, params) {
  const scope = collectionContext.getStore();
  if (!scope?.collection) return;
  const { project } = scope;
  const collectionOnly = scope.collectionOnly === true;
  const descriptor = registry.getRequest(method);
  const properties = descriptor?.paramsSchema?.properties || {};
  let effectiveProject = project;
  let effectiveThreadCwd = '';
  // The OS namespace already confines the entire collection, including caches
  // outside a project's cwd. Tell the official runtime when isolation is
  // external rather than trying to create a nested Linux sandbox. Explicit
  // read-only and named permission profiles retain their stricter semantics.
  if (properties.sandbox && !params.permissions && params.sandbox !== 'read-only') params.sandbox = 'danger-full-access';
  if (properties.sandboxPolicy && !params.permissions && !params.permissionProfile && params.sandboxPolicy?.type !== 'readOnly') {
    const policies = descriptor.rootSchema?.definitions?.SandboxPolicy?.oneOf || [];
    const external = policies.some((policy) => policy.properties?.type?.enum?.includes('externalSandbox'));
    if (external) params.sandboxPolicy = { type: 'externalSandbox', networkAccess: 'enabled' };
    else params.sandboxPolicy = { type: 'dangerFullAccess' };
  }
  const threadIds = [...new Set([
    ...(typeof params.threadId === 'string' ? [params.threadId] : []),
    ...(Array.isArray(params.threadIds) ? params.threadIds : []),
    ...(method === 'thread/list' && typeof params.ancestorThreadId === 'string' ? [params.ancestorThreadId] : []),
    ...(method === 'thread/list' && typeof params.parentThreadId === 'string' ? [params.parentThreadId] : []),
  ])];
  if (collectionOnly) {
    for (const threadId of threadIds) {
      const owner = await resolveCollectionThread(scope, threadId);
      if (!effectiveThreadCwd) {
        effectiveThreadCwd = owner.cwd;
        effectiveProject = owner.project;
      }
    }
  } else {
    for (const threadId of threadIds) {
      let cwd = scope.threads.get(threadId);
      if (!cwd) {
        const value = await codex.request('thread/read', { threadId, includeTurns: false });
        cwd = path.resolve(value.thread?.cwd || '/');
        scope.threads.set(threadId, cwd);
        while (scope.threads.size > 4096) scope.threads.delete(scope.threads.keys().next().value);
      }
      if (cwd !== project.path) {
        throw scopeError('THREAD_PROJECT_MISMATCH', '此会话属于其他项目，请切换到对应项目。', 403);
      }
    }
  }
  if (method === 'thread/list') {
    delete params.projectId;
    if (collectionOnly) {
      // Newer official schemas accept an array of exact cwd filters. This
      // keeps pagination and official filtering intact; older runtimes fall
      // back to an unfiltered call and the result is safely checked below.
      if (properties.cwd && schemaAllowsArray(properties.cwd, descriptor.rootSchema)) {
        params.cwd = scope.collection.projects.map((item) => item.path);
      } else {
        delete params.cwd;
      }
    } else {
      if (!properties.cwd) throw scopeError('COLLECTION_THREAD_FILTER_UNAVAILABLE', '当前官方版本不支持按项目读取会话。', 503);
      params.cwd = project.path;
    }
  }
  if (['thread/start', 'thread/resume', 'thread/fork'].includes(method)) {
    if (params.path || params.history) throw scopeError('COLLECTION_THREAD_IMPORT_UNSUPPORTED', '请通过项目内的官方会话 ID 继续开发。', 400);
    params.cwd = collectionOnly && effectiveThreadCwd ? effectiveThreadCwd : project.path;
    delete params.projectId;
    if (properties.projectId && registry.getRequest('project/create')) {
      params.projectId = await scopedOfficialProjectId(scope, collectionOnly ? effectiveProject : project);
    }
    delete params.dynamicTools;
  }
  if ((method === 'turn/start' || method === 'thread/settings/update') && properties.cwd) {
    params.cwd = collectionOnly && effectiveThreadCwd ? effectiveThreadCwd : project.path;
  }
  if (method === 'command/exec' && properties.cwd) {
    if (params.cwd === undefined || params.cwd === null || params.cwd === '') {
      params.cwd = collectionOnly && effectiveThreadCwd ? effectiveThreadCwd : project.path;
    } else {
      const requestedCwd = resolvedPath(params.cwd);
      const requestedProject = collectionOnly ? collectionProjectForPath(scope, requestedCwd) : project;
      const allowed = collectionOnly
        ? Boolean(requestedProject && (!effectiveThreadCwd || requestedProject.id === effectiveProject.id))
        : projectContainsPath(project.path, requestedCwd);
      if (!allowed) {
        throw scopeError('COMMAND_PROJECT_CWD_MISMATCH', collectionOnly
          ? '命令工作目录必须位于当前项目集合内，并与会话所属项目一致。'
          : '命令工作目录必须位于当前项目目录内。', 403);
      }
      params.cwd = requestedCwd;
    }
  }
  if (method === 'thread/metadata/update' && Object.hasOwn(params, 'projectId')) {
    if (collectionOnly && !effectiveProject) throw scopeError('COLLECTION_PROJECT_SCOPE_UNAVAILABLE', '集合会话没有可用项目归属。', 503);
    const officialProjectId = await scopedOfficialProjectId(scope, collectionOnly ? effectiveProject : project);
    if (params.projectId === null || params.projectId === '') params.projectId = officialProjectId;
    else if (params.projectId !== officialProjectId) {
      throw scopeError('PROJECT_PROJECT_MISMATCH', '此项目元数据属于其他项目，请切换到对应项目。', 403);
    }
  }
  if (COLLECTION_PROJECT_METHODS.has(method)) {
    if (collectionOnly) {
      throw scopeError('COLLECTION_PROJECT_SCOPE_UNAVAILABLE', '集合直连会话不暴露项目管理接口。', 403);
    }
    if (method === 'project/list') {
      throw scopeError('COLLECTION_PROJECT_LIST_UNAVAILABLE', '集合项目只能通过网页项目路由读取，不能跨项目列出官方项目。', 403);
    }
    if (method === 'project/import') {
      throw scopeError('COLLECTION_PROJECT_IMPORT_UNSUPPORTED', '集合内项目必须使用当前网页项目的官方项目映射。', 400);
    }
    if (method === 'project/delete') {
      throw scopeError('COLLECTION_PROJECT_DELETE_UNSUPPORTED', '请通过集合删除流程移除项目及其运行时数据。', 400);
    }
    if (method === 'project/create') {
      // project/create is still an official request, but its identity and root
      // are owned by the current Web project.  This keeps a raw RPC caller from
      // creating an unscoped project in the collection runtime.
      params.idempotencyKey = String(project.id);
      params.name = project.name;
      params.roots = [{ path: project.path }];
      const metadata = params.metadata && typeof params.metadata === 'object' && !Array.isArray(params.metadata)
        ? params.metadata : {};
      params.metadata = { ...metadata, collectionId: String(scope.collection.id), webProjectId: String(project.id) };
    } else {
      const officialProjectId = await scopedOfficialProjectId(scope, project);
      if (params.projectId !== officialProjectId) {
        throw scopeError('PROJECT_PROJECT_MISMATCH', '此项目操作属于其他项目，请切换到对应项目。', 403);
      }
      if (method === 'project/update' && Object.hasOwn(params, 'name')) params.name = project.name;
      if (method === 'project/update' && Object.hasOwn(params, 'roots')) params.roots = [{ path: project.path }];
      if (method === 'project/update' && Object.hasOwn(params, 'metadata')) {
        const metadata = params.metadata && typeof params.metadata === 'object' && !Array.isArray(params.metadata)
          ? params.metadata : {};
        params.metadata = { ...metadata, collectionId: String(scope.collection.id), webProjectId: String(project.id) };
      }
      if (method === 'project/move' && params.beforeProjectId !== undefined
          && params.beforeProjectId !== null && params.beforeProjectId !== ''
          && params.beforeProjectId !== officialProjectId) {
        throw scopeError('PROJECT_PROJECT_MISMATCH', '项目排序目标属于其他项目，请切换到对应项目。', 403);
      }
    }
  }
  if (method === 'turn/start' || method === 'turn/steer') {
    const shared = await collections.store.getMemory(scope.collection.id);
    const local = collectionOnly
      ? { instructions: '', revision: '0' }
      : await collections.store.getMemory(scope.collection.id, project.id);
    applyCollectionMemory({ method, params, descriptor, shared, local });
  }
}

function errorStatus(error) {
  if (Number(error.status)) return Number(error.status);
  if (error.code === 'CODEX_RPC_TIMEOUT') return 504;
  if (['CODEX_APP_SERVER_EXITED', 'CODEX_CLIENT_BUSY', 'CODEX_WEBSOCKET_DISCONNECTED', 'WEBSOCKET_UNAVAILABLE'].includes(error.code)) return 503;
  if (error instanceof CodexRpcError) {
    if (/no rollout found for thread id|thread not found|unknown thread/i.test(String(error.rpc?.message || error.message || ''))) return 404;
    if (error.rpc?.code === -32602) return 400;
    if (error.rpc?.code === -32001) return 503;
    return 502;
  }
  return 500;
}

function compactRpcError(error) {
  if (!(error instanceof CodexRpcError)) return null;
  const raw = String(error.rpc?.message || error.message || '').trim();
  const beforeMarkup = raw.indexOf('<');
  const message = (beforeMarkup >= 0 ? raw.slice(0, beforeMarkup) : raw).replace(/\s+/g, ' ').trim();
  return { code: error.rpc?.code ?? null, message: (message || 'Codex upstream request failed').slice(0, 240) };
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
    if (url.pathname === '/healthz') return json(res, 200, { status: 'ok' });
    if (url.pathname === '/readyz') return json(res, codex.isReady() ? 200 : 503, { status: codex.isReady() ? 'ready' : 'not-ready' });
    if (url.pathname === '/api/conversation-settings' || url.pathname === '/api/conversations') {
      return await conversationsApi(req, res, url);
    }
    if (remoteCollections && url.pathname === '/api/control') return await api(req, res, url);
    if (url.pathname.startsWith('/api/collections')) return await collectionApi(req, res, url);
    const remoteCollectionRoute = url.pathname.startsWith('/api/') && url.searchParams.has('collection')
      && !['/api/login', '/api/session', '/api/logout', '/api/control'].includes(url.pathname)
      && !await collectionLocations.ownsLocal(String(url.searchParams.get('collection') || '').trim());
    if (remoteCollections && remoteCollectionRoute) {
      if (!requireAuth(req, res)) return;
      if (url.pathname !== '/api/collections' && !url.pathname.startsWith('/api/collections/')
          && !String(url.searchParams.get('collection') || '').trim()) {
        return json(res, 400, { error: 'INVALID_COLLECTION_SCOPE', message: '远端执行必须指定项目集合，不能访问开发机的普通运行时。' });
      }
      let body = null;
      if (req.method !== 'GET') {
        if (!requireOrigin(req, res)) return;
        if (url.pathname === '/api/rpc') {
          const envelope = methodEnvelope(await readJson(req, config.bodyLimit));
          if (!config.experimental && EXPERIMENTAL_ONLY_CLIENT_REQUESTS.has(envelope.method)) return rejectExperimentalMethod(res, envelope.method);
          if (!controlState.webWriteEnabled && methodRisk(envelope.method) !== 'read') return rejectWebWrite(res, envelope.method);
          if (!accessAllows(envelope.method)) return json(res, 403, { error: 'METHOD_BLOCKED_BY_ACCESS_PROFILE', profile: config.accessProfile });
          if (req.method === 'POST' && turnStartDedupeKey(envelope.method, envelope.params, envelope.clientRequestId)) {
            try { return json(res, 200, await remoteCollections.submit(url, envelope)); }
            catch (error) { if (error.backendReply) return json(res, error.status, error.backendReply); throw error; }
          }
          body = JSON.stringify(envelope);
        } else if (!controlState.webWriteEnabled || config.accessProfile === 'read') return rejectWebWrite(res, 'collections/manage');
      }
      return await remoteCollections.forward(req, res, url, body);
    }
    if (url.pathname.startsWith('/api/')) {
      if (url.pathname === '/api/context-settings') return await api(req, res, url);
      const collectionId = url.searchParams.get('collection');
      if (collectionId && !['/api/login', '/api/session', '/api/logout'].includes(url.pathname)) {
        if (!requireAuth(req, res)) return;
        const scope = await collections.context(collectionId, url.searchParams.get('project'));
        return await collections.run(scope, req, res, () => api(req, res, url));
      }
      return await api(req, res, url);
    }
    if (serveStatic(req, res, url.pathname)) return;
    res.writeHead(404, secureHeaders({ 'Content-Type': 'text/plain; charset=utf-8' })); res.end('Not found');
  } catch (error) {
    if (res.destroyed || res.writableEnded) return;
    const rpcError = compactRpcError(error);
    const publicMessage = rpcError?.message || String(error.message || '').replace(/\s+/g, ' ').slice(0, 1200);
    const requestContext = error.requestMethod ? ` method=${error.requestMethod}` : '';
    console.error(`[request]${requestContext} ${error.code || (rpcError ? 'CODEX_RPC_ERROR' : 'INTERNAL_ERROR')}: ${publicMessage}`);
    const status = errorStatus(error);
    json(res, status, { error: error.code || (rpcError ? 'CODEX_RPC_ERROR' : 'INTERNAL_ERROR'), message: publicMessage, ...(rpcError ? { rpc: rpcError } : {}) },
      status === 413 ? { Connection: 'close' } : {});
  }
});

server.headersTimeout = 10_000;
// A bounded 50 MiB upload over a slower connection may legitimately take
// longer than 30 seconds; header and keepalive deadlines stay short.
server.requestTimeout = 5 * 60_000;
server.keepAliveTimeout = 5_000;
server.maxHeadersCount = 64;
server.maxRequestsPerSocket = 1_000;

server.listen(config.port, config.host, async () => {
  console.log(`Codex App Server Web listening on http://${config.host}:${config.port}`);
  console.log(`Codex: ${registry.version}`);
  console.log(`Official schema: ${registry.digest.slice(0, 16)} (${registry.requests.length} requests)`);
  console.log(`Access profile: ${config.accessProfile}`);
  console.log(`Official transport: ${config.codexTransport}${config.codexTransport === 'websocket' ? ` ${config.codexServerUrl}` : ''}`);
  console.log(`MCP Apps Host: ${config.mcpAppsEnabled ? 'enabled' : 'disabled'}; Dynamic Tool Host: ${dynamicToolHost.size} configured`);
  try { await codex.start(); }
  catch (error) { scopeState().fatalCodexError = error.message; console.error(`Codex App Server failed: ${error.message}`); scheduleCodexRestart(); }
});

let shuttingDown = false;
async function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`Shutting down (${signal})`);
  if (scopeState().restartTimer) clearTimeout(scopeState().restartTimer);
  clearInterval(attachmentMaintenanceTimer);
  pushEvent('webRestarting', { reason: 'service-shutdown', runtimeBootId });
  for (const res of [...sseClients.keys()]) {
    removeSseClient(res);
    try { res.end(); } catch { try { res.destroy(); } catch { /* ignore */ } }
  }
  dynamicToolHost.close();
  server.close();
  server.closeAllConnections?.();
  server.closeIdleConnections?.();
  codex.close();
  const force = setTimeout(() => process.exit(1), 12_000); force.unref();
  await Promise.all([collections.close(), remoteCollections?.close()]);
  clearTimeout(force);
  process.exit(0);
}
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
