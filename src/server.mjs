import { applyThreadContextUsage, indexContextUsage } from '../public/context-usage.js';
import { companions as companionIdentities } from '../public/companion-identity.js';
import { findMcpServer } from '../public/mcp-catalog.js';
import { Schedules, scheduleTargetThreadId, previewCronSchedule } from './schedules.mjs';
import { createMuseJarvisHandler } from './muse-jarvis.mjs';
import { createDotsBridgeHandler } from './dots-bridge.mjs';
import { createGeminiBridgeHandler } from './gemini-bridge.mjs';
import { observeScheduleReceipt, scheduleReceipt } from './companions/deadline.mjs';
import { createCompanionsHub } from './companions/hub.mjs';
import { createCloudBrowserHandler, viewerFrameOrigin } from './cloud-browser.mjs';
import { createFlowCreditsHandler } from './flow-credits.mjs';
import { memoryRoutingEnabled, getMemoryBridgeRoutingSnapshot, saveMemoryBridgeRouting, syncMemoryBridgePrimaryKey, testMemoryBridgeRoute } from './memorybridge-routing.mjs';
import { ScheduleWorker, scheduleTool, checkScheduleTarget, prepareBoundScheduleThread } from './schedule-worker.mjs';
import { PushService } from './push-service.mjs';
import { ConversationFiles } from './conversation-files.mjs';
import { HistoryAssets } from './history-assets.mjs';
import { SubmittedInputs } from './submitted-inputs.mjs';
import { isArchivedThreadRejection, nativeThreadArchived } from './thread-archive-state.mjs';
import { compareThreadRecency } from '../public/thread-recency.js';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import { pipeline } from 'node:stream';
import { randomUUID, createHash } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { SandboxSessionStore, purgePendingSpoolForSessions, readSandboxNativeContext } from './sandbox-sessions.mjs';
import { SandboxHistory } from './sandbox-history.mjs';
import { readRolloverExternalTurns, readRolloverTurns } from './handoff-history.mjs';
import {
  RolloverLinkStore,
  buildRolloverCarryoverSummary,
  measureThreadFootprint,
  DEFAULT_ROLLOVER_RECOMMEND_BYTES,
} from './thread-rollover.mjs';
import { inspectOwnedLocalTree } from './local-tree-removal.mjs';
import { purgeThreadArtifacts, runCodexWebLifecycleMaintenance } from './lifecycle-maintenance.mjs';
import { config as hostConfig } from './config.mjs';
import { inspectCollectionStorage, verifyNativeRemoval, exclusiveCollectionAssets } from './collection-storage.mjs';
import { LocalCollections, isPathInside, collectionContext, runtimeState, scopedConfig, scopeError } from './local-collections.mjs';
import { readAccountApps, accountChannel, readToolOverlap, accountToolAllowed, accountResourceAllowed } from './collection-apps.mjs';
import { browseCollectionDirectories, createCollectionDirectory } from './collection-directories.mjs';
import { applyCollectionMemory, COLLECTION_MEMORY_SOURCE } from './collection-memory.mjs';
import { RATE_LIMIT_EVENT, RATE_LIMIT_STATE_NAME, RateLimitMonitor } from './usage-monitor.mjs';
const config = scopedConfig(hostConfig);
import {
  ATTACHMENT_DIRECTORY,
  ATTACHMENT_RETENTION_DAYS,
  attachmentFilePath,
  attachmentStagingDirectory,
  loadAttachmentWorkspaces,
  forgetAttachmentWorkspace,
  pruneTrackedAttachmentArtifacts,
  rememberAttachmentWorkspace,
} from './attachment-maintenance.mjs';
import { CodexAppServer, CodexClientBusyError, CodexRpcError } from './codex-client.mjs';
import { LegacyHistoryReader } from './legacy-history.mjs';
import { createGoogleMonitor } from './google-monitor.mjs';
import { createColabPushWatcher } from './colab-push-watcher.mjs';
import { createDeepSeekMonitor } from './deepseek-monitor.mjs';
import { createVercelMonitor, findVercelProvider } from './vercel-monitor.mjs';
import { createGcloudMonitor } from './gcloud-monitor.mjs';
import { ExternalAgentBridge, parseExternalModel, isExternalModel, isCompanionModel, stripHandoffBlocks, isUnmaterializedNativeHistory } from './external-agent-bridge.mjs';
import { CUSTOM_API_FORMATS } from './custom-providers.mjs';
import { withExternalLiveStatus } from './external-live-status.mjs';
import { RuntimeDetails } from './runtime-details.mjs';
import { ensureSharedSkillsDirSync, listNeutralSharedSkillsSync } from './shared-skills.mjs';
import { missingThreadResponse, requestLoadedThread } from './loaded-thread-request.mjs';
import { ensureLoadedThreadSubscription, forgetThreadSubscription, findNativeTurn } from './thread-subscriptions.mjs';
import { readNativeQueueState } from './native-queue-state.mjs';
import { SharedMcpRelay, prepareSharedMcpThread, recoverSharedMcpThread, readRecordedRolloutModel, readRecordedRolloutCollaborationMode } from './shared-mcp.mjs';
import { StandaloneChatgptMcpHub, buildCollectionAllocationsCatalog, subMcpAllowedByPolicy } from './cweb-chatgpt-mcp.mjs';
import { DynamicToolHost } from './dynamic-tool-host.mjs';
import { OfficialSchemaRegistry, NeutralSchemaRegistry } from './schema-registry.mjs';
import { NeutralThreadStore, neutralThreadStorePath } from './neutral-thread-store.mjs';
import { createPlatformEngineRegistry } from './engines/index.mjs';
import { pruneStateArtifacts, collectKnownThreadIds } from './state-maintenance.mjs';
import { ConversationStore } from './conversation-store.mjs';
import { ContextSettings } from './context-settings.mjs';
import { ModelSettingsStore, modelScopeKey } from './model-settings.mjs';
import { RollingSessions } from './rolling-sessions.mjs';
import { sessionState } from './session-state.mjs';
import { CodexEarlyCompaction, nativeCompactionParams } from './early-compaction.mjs';
import { assertDeclaredAttachmentSize, pipeAttachmentBody } from './attachment-upload.mjs';
import { writeAttachmentViaStdio } from './attachment-file-client.mjs';
import {
  SessionStore, SlidingRateLimit, canonicalExactOrigin, isLoopbackHost, json, parseCookies,
  readJson, safeEqualText, sameOrigin, secureHeaders,
} from './security.mjs';
import { PLATFORM_ONLY_SERVER_REQUESTS, protocolSupportSummary } from '../public/protocol-support.js';
import { MCP_APPS_EXTENSION, MCP_APPS_MIME } from '../public/mcp-app-core.js';
import { timestampMs } from '../public/thread-recency.js';

const APP_VERSION = '0.4.0';
const runtimeDetails = new RuntimeDetails();
let taskNotifications = null;
let schedules, scheduleWorker;
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const publicDir = path.join(root, 'public');
const schemaDir = path.join(config.stateDir, config.experimental ? 'schema-experimental' : 'schema-stable');
const controlFile = path.join(config.stateDir, 'control.json');
fs.mkdirSync(config.stateDir, { recursive: true, mode: 0o700 });
const stateMaintenance = pruneStateArtifacts(config.stateDir);
if (stateMaintenance.removed.length) console.log(`Removed ${stateMaintenance.removed.length} stale state artifact(s)`);
if (stateMaintenance.fileErrors) console.error(`State maintenance skipped ${stateMaintenance.fileErrors} unsafe or unreadable artifact(s)`);
const trackedAttachmentWorkspaces = new Set([config.workspace]);
try { rememberAttachmentWorkspace(config.stateDir, config.workspace); } catch (error) { console.error(`Attachment workspace registry unavailable: ${error.message}`); }
try {
  const attachmentMaintenance = pruneTrackedAttachmentArtifacts(config.stateDir, { fallbackWorkspaces: [...trackedAttachmentWorkspaces] });
  if (attachmentMaintenance.removed.length || attachmentMaintenance.stagingRemoved.length) {
    console.log(`Removed ${attachmentMaintenance.removed.length} expired attachment artifact(s) and ${attachmentMaintenance.stagingRemoved.length} upload staging file(s)`);
  }
} catch (error) { console.error(`Attachment maintenance failed: ${error.message}`); }
let shuttingDown = false;
const attachmentMaintenanceTimer = setInterval(() => {
  void runAttachmentMaintenanceOnce();
}, 60 * 60 * 1000);
attachmentMaintenanceTimer.unref?.();

let registry;
function localImageInputSupported() {
  const userInput = registry?.getRequest('turn/start')?.rootSchema?.definitions?.UserInput;
  return Array.isArray(userInput?.oneOf) && userInput.oneOf.some((variant) =>
    variant?.properties?.type?.enum?.includes('localImage')
    && variant?.properties?.path?.type === 'string');
}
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

// This is an owner setting for the local companion monitor. The Codex
// execution policy and remote collection sync cannot enable it.
function companionReviewSupported() {
  return hostConfig.requireAuth === true && cloudBrowserApi?.hasReviewRelay() === true
    && companionsHub.enabled && companionsHub.reviewHistory.available();
}
function unattendedReview() {
  return controlState.companionAutoAllow === true && controlState.webWriteEnabled === true
    && hostConfig.accessProfile !== 'read' && companionReviewSupported();
}
const DEFAULT_CONTROL_STATE = { webWriteEnabled: true, autonomousMode: config.autonomousMode, companionAutoAllow: false };
function loadControlState() {
  try {
    const value = JSON.parse(fs.readFileSync(controlFile, 'utf8'));
    return {
      webWriteEnabled: value?.webWriteEnabled !== false,
      autonomousMode: typeof value?.autonomousMode === 'boolean' ? value.autonomousMode : config.autonomousMode,
      companionAutoAllow: value?.companionAutoAllow === true,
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
    companionReviewSupported: companionReviewSupported(),
    effectiveCompanionAutoAllow: unattendedReview(),
    autonomousSupported: support.supported,
  };
}
function saveControlState(next) {
  const updated = {
    webWriteEnabled: next?.webWriteEnabled !== false,
    autonomousMode: typeof next?.autonomousMode === 'boolean' ? next.autonomousMode : controlState.autonomousMode,
    companionAutoAllow: next?.companionAutoAllow === true,
  };
  const temporary = `${controlFile}.tmp-${process.pid}`;
  fs.writeFileSync(temporary, `${JSON.stringify(updated)}\n`, { mode: 0o600 });
  fs.renameSync(temporary, controlFile);
  const reviewChanged = updated.companionAutoAllow !== controlState.companionAutoAllow
    || updated.webWriteEnabled !== controlState.webWriteEnabled;
  controlState = updated;
  if (reviewChanged) cloudBrowserApi?.reviewSettingsChanged();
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

function codexDisabledError(message = '') {
  const detail = message || (config.codexEnabled
    ? 'OpenAI Codex 运行时当前不可用，请切换到其他可用引擎或检查 Codex 服务状态。'
    : 'OpenAI Codex 引擎当前未启用（CWEB_DISABLE_CODEX=1），请切换到其他可用引擎。');
  return Object.assign(new Error(detail), { status: 503, code: 'CODEX_ENGINE_DISABLED' });
}

function createDisabledCodexClient() {
  return {
    initializeResult: null,
    isReady: () => false,
    pendingServerRequests: () => [],
    start: async () => null,
    close: () => {},
    on: () => {},
    off: () => {},
    request: async (method) => { throw codexDisabledError(`Codex 引擎未启用，无法调用 ${method}。`); },
    notify: async (method) => { throw codexDisabledError(`Codex 引擎未启用，无法发送通知 ${method}。`); },
    respond: () => {},
    respondError: () => {},
  };
}

let codexAvailable = false;
let codexUnavailableReason = null;

if (!config.codexEnabled) {
  codexAvailable = false;
  codexUnavailableReason = 'Disabled via CWEB_DISABLE_CODEX=1';
  registry = new NeutralSchemaRegistry({ experimental: config.experimental, reason: codexUnavailableReason });
} else {
  try {
    registry = new OfficialSchemaRegistry({
      dir: schemaDir, codexBin: config.codexBin, experimental: config.experimental,
      refresh: process.env.CWEB_SCHEMA_REFRESH !== '0',
    });
    codexAvailable = true;
  } catch (error) {
    if (config.requireCodex) {
      console.error(`Failed to load official Codex schemas: ${error.message}`);
      process.exit(3);
    }
    codexAvailable = false;
    codexUnavailableReason = error.message;
    console.warn(`Codex runtime unavailable (${error.message}); booting in engine-neutral mode.`);
    registry = new NeutralSchemaRegistry({ experimental: config.experimental, reason: codexUnavailableReason });
  }
}

let dynamicToolHost;
try { dynamicToolHost = DynamicToolHost.load(config.dynamicToolsFile); }
catch (error) {
  console.error(`Failed to load Dynamic Tool Host configuration: ${error.message}`);
  process.exit(2);
}

if (codexAvailable && dynamicToolHost.size) {
  const descriptor = registry.getRequest('thread/start');
  if (!config.experimental || !descriptor?.paramsSchema?.properties?.dynamicTools) {
    console.error('Loaded official protocol does not expose experimental thread/start.dynamicTools; refusing to advertise configured Dynamic Tools.');
    process.exit(3);
  }
}

const MCP_REQUIRED_METHODS = ['mcpServerStatus/list', 'mcpServer/resource/read', 'mcpServer/tool/call'];
if (codexAvailable && config.mcpAppsEnabled) {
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

const legacyHistory = new LegacyHistoryReader();
const codexOptions = {
  fullHistoryReader: legacyHistory,
  codexBin: config.codexBin, cwd: config.workspace, experimental: config.experimental,
  transport: config.codexTransport, serverUrl: config.codexServerUrl,
  capabilities: clientCapabilities, timeoutMs: config.rpcTimeoutMs, maxPending: config.maxPendingRpc,
  maxServerRequests: config.maxPendingRpc, maxStdinBufferBytes: config.maxStdinBufferBytes,
  maxLineBytes: config.maxJsonlLineBytes,
};
const defaultCodex = codexAvailable ? new CodexAppServer(codexOptions) : createDisabledCodexClient();
const neutralThreadStores = new Map();
function neutralThreadsFor(stateDir = config.stateDir) {
  const resolved = path.resolve(String(stateDir || hostConfig.stateDir));
  if (!neutralThreadStores.has(resolved)) {
    neutralThreadStores.set(resolved, new NeutralThreadStore(neutralThreadStorePath(resolved)));
    while (neutralThreadStores.size > 64) neutralThreadStores.delete(neutralThreadStores.keys().next().value);
  }
  return neutralThreadStores.get(resolved);
}
function resolveCodexClientForThread(threadId, stateDir = config.stateDir, baseClient = null) {
  const id = String(threadId || '').trim();
  const activeClient = baseClient || (collectionContext.getStore()?.client || defaultCodex);
  const store = neutralThreadsFor(stateDir);
  if (id && store.has(id)) {
    const attached = store.resolveCodexThreadId(id);
    if (!attached || !codexAvailable) return null;
    return {
      nativeThreadId: attached,
      isReady: () => Boolean(activeClient?.isReady?.()),
      request: (method, params = {}, timeoutMs = config.rpcTimeoutMs, signal = null) => {
        const mapped = params && typeof params === 'object' && params.threadId === id
          ? { ...params, threadId: attached }
          : params;
        return activeClient.request(method, mapped, timeoutMs, signal);
      },
    };
  }
  if (!codexAvailable) return null;
  return activeClient;
}
function remapMessageThreadId(message, fromId, toId) {
  if (!message || typeof message !== 'object' || !fromId || !toId || fromId === toId) return message;
  const params = message.params;
  if (!params || typeof params !== 'object') return message;
  let changed = false;
  const nextParams = { ...params };
  if (nextParams.threadId === fromId) { nextParams.threadId = toId; changed = true; }
  if (nextParams.thread && typeof nextParams.thread === 'object' && nextParams.thread.id === fromId) {
    nextParams.thread = { ...nextParams.thread, id: toId };
    changed = true;
  }
  if (nextParams.turn && typeof nextParams.turn === 'object' && nextParams.turn.threadId === fromId) {
    nextParams.turn = { ...nextParams.turn, threadId: toId };
    changed = true;
  }
  return changed ? { ...message, params: nextParams } : message;
}
const historyAssetStores = new Map();
function historyAssets() {
  const project = collectionContext.getStore()?.project?.path || '';
  const root = path.join(config.stateDir, 'history-assets', createHash('sha256').update(project).digest('hex').slice(0, 24));
  if (!historyAssetStores.has(root)) historyAssetStores.set(root, new HistoryAssets(root));
  while (historyAssetStores.size > 64) historyAssetStores.delete(historyAssetStores.keys().next().value);
  return historyAssetStores.get(root);
}
const conversationFiles = new ConversationFiles(hostConfig.stateDir);
function conversationFileScope() {
  let saved;
  return { id: '', allows: ws => Boolean(ws && (trackedAttachmentWorkspaces.has(ws) ||
    (saved ??= loadAttachmentWorkspaces(hostConfig.stateDir)).includes(ws))) };
}

// Presentation failures must not interrupt a turn, drop events or cause a
// successful attachment upload to be retried by the client.
function indexConversationFiles(action, value) {
  try { conversationFiles[action](value, conversationFileScope()); }
  catch (error) { console.warn('[conversation-files]', action, error.code || error.name); }
}
const defaultScope = { client: defaultCodex, state: runtimeState() };
function submittedInputs(project = collectionContext.getStore()?.project?.path || '') {
  const state = (collectionContext.getStore() || defaultScope).state;
  const root = path.join(config.stateDir, 'submitted-inputs', createHash('sha256').update(project).digest('hex').slice(0, 24));
  state.submittedInputs ??= new Map();
  if (!state.submittedInputs.has(root)) state.submittedInputs.set(root, new SubmittedInputs(root));
  return state.submittedInputs.get(root);
}
const contextSettings = new ContextSettings(path.join(hostConfig.stateDir, 'context-settings.json'));
const modelSettings = new ModelSettingsStore(path.join(hostConfig.stateDir, 'model-settings.json'));
const sandboxHistory = new SandboxHistory(path.join(hostConfig.stateDir, 'sandbox-history.sqlite'));
const rolloverHistories = new Map();
function rolloverHistoryStore(stateDir = config.stateDir) {
  const resolved = path.resolve(String(stateDir || hostConfig.stateDir));
  if (!rolloverHistories.has(resolved)) {
    rolloverHistories.set(resolved, new SandboxHistory(path.join(resolved, 'rollover-history.sqlite')));
    while (rolloverHistories.size > 64) {
      const oldestKey = rolloverHistories.keys().next().value;
      const oldest = rolloverHistories.get(oldestKey);
      rolloverHistories.delete(oldestKey);
      try { oldest?.close(); } catch { /* ignore */ }
    }
  }
  return rolloverHistories.get(resolved);
}
const rolloverLinkStores = new Map();
function rolloverLinkStore(stateDir = config.stateDir) {
  const resolved = path.resolve(String(stateDir || hostConfig.stateDir));
  if (!rolloverLinkStores.has(resolved)) {
    rolloverLinkStores.set(resolved, new RolloverLinkStore(path.join(resolved, 'rollover-links.json')));
    while (rolloverLinkStores.size > 64) rolloverLinkStores.delete(rolloverLinkStores.keys().next().value);
  }
  return rolloverLinkStores.get(resolved);
}
function archivedTurnsMetadataForThread(tid) {
  const id = String(tid || '').trim();
  if (!id) return [];
  const out = [];
  if (!collectionContext.getStore()?.collection) {
    const sbKey = sandboxSessions.get(id)?.historyKey;
    if (sbKey) out.push(...sandboxHistory.metadata(sbKey));
  }
  try {
    const roKey = rolloverLinkStore(config.stateDir).historyKey(id);
    if (roKey) out.push(...rolloverHistoryStore(config.stateDir).metadata(roKey));
  } catch { /* preserve corrupt registry fail-closed */ }
  return out;
}
function archivedTurnByIdForThread(tid, turnId) {
  const id = String(tid || '').trim();
  const turn = String(turnId || '').trim();
  if (!id || !turn) return null;
  if (!collectionContext.getStore()?.collection) {
    const sbKey = sandboxSessions.get(id)?.historyKey;
    const sbFound = sbKey ? sandboxHistory.turn(sbKey, turn) : null;
    if (sbFound) return sbFound;
  }
  try {
    const roKey = rolloverLinkStore(config.stateDir).historyKey(id);
    if (roKey) return rolloverHistoryStore(config.stateDir).turn(roKey, turn);
  } catch { /* preserve corrupt registry fail-closed */ }
  return null;
}
function archivedSearchTurnsForThread(tid, query) {
  const id = String(tid || '').trim();
  const q = String(query || '');
  if (!id || !q) return [];
  const out = [];
  if (!collectionContext.getStore()?.collection) {
    const sbKey = sandboxSessions.get(id)?.historyKey;
    if (sbKey) out.push(...sandboxHistory.search(sbKey, q));
  }
  try {
    const roKey = rolloverLinkStore(config.stateDir).historyKey(id);
    if (roKey) out.push(...rolloverHistoryStore(config.stateDir).search(roKey, q));
  } catch { /* preserve corrupt registry fail-closed */ }
  return out;
}
const threadRolloverInFlight = new Set();
const sandboxIdleMsEnv = Number(process.env.CWEB_SANDBOX_IDLE_MS);
const sandboxSessions = new SandboxSessionStore(
  path.join(hostConfig.stateDir, 'sandbox-sessions.json'),
  Number.isFinite(sandboxIdleMsEnv) && sandboxIdleMsEnv > 0 ? { idleMs: sandboxIdleMsEnv } : {},
);
function hostCodexHome() {
  return process.env.CODEX_HOME ? path.resolve(process.env.CODEX_HOME) : path.join(os.homedir(), '.codex');
}
const earlyCompactionControllers = new WeakMap();
function earlyCompactionController() {
  const client = collectionContext.getStore()?.client || defaultCodex;
  if (!earlyCompactionControllers.has(client)) earlyCompactionControllers.set(client, new CodexEarlyCompaction());
  return earlyCompactionControllers.get(client);
}
const sharedMcpRelay = new SharedMcpRelay();
const chatgptMcpHub = new StandaloneChatgptMcpHub({
  scopeMode: hostConfig.chatgptScope,
  additionalAccountApps: hostConfig.sharedAccountAppIds,
  getClient: async () => collectionContext.getStore()?.client || defaultCodex,
  cwd: config.workspace,
  writable: () => controlState.webWriteEnabled !== false && hostConfig.accessProfile !== 'read',
  syncAntigravity: true,
  allowDefaultUpstreams: true,
});
const externalBridge = new ExternalAgentBridge({
  createSharedMcp: process.env.CWEB_SHARED_MCP === '0' ? null : async ({ threadId, collectionScope: scope, threadStatus, threadModel, threadPath, readOnly = false }) => {
    const client = scope?.client || defaultCodex;
    const ownerCol = resolveCollectionForThreadSync(threadId);
    const directUpstreams = chatgptMcpHub.directUpstreams;
    const codexHasMcp = codexAvailable && MCP_REQUIRED_METHODS.every(method => registry.getRequest(method));
    if (!codexHasMcp && !directUpstreams) {
      if (!codexAvailable) return null;
      throw scopeError('SHARED_MCP_UNSUPPORTED', '当前官方 Codex 未提供共享 MCP 所需接口。', 503);
    }
    // Loading the official runtime also establishes its authenticated MCP
    // connections. This performs no model inference and does not read full work.
    const attachedCodexTid = neutralThreadsFor(hostConfig.stateDir).resolveCodexThreadId(threadId);
    const subMcpCatalog = await chatgptMcpHub.catalog().catch(() => null);
    const mcpCodexTid = attachedCodexTid || subMcpCatalog?.threadId || '';
    if (codexHasMcp && attachedCodexTid) {
      try {
        await prepareSharedMcpThread(
          client,
          { threadId: attachedCodexTid, status: threadStatus, model: threadModel, path: threadPath },
          registry.getRequest('thread/resume'),
        );
      } catch (prepErr) {
        if (!directUpstreams) throw prepErr;
      }
    }
    const safeRequest = codexHasMcp && mcpCodexTid
      ? (method, reqParams = {}, timeoutMs, signal) => {
          const mapped = reqParams && typeof reqParams === 'object' && reqParams.threadId === threadId
            ? { ...reqParams, threadId: mcpCodexTid }
            : reqParams;
          return client.request(method, mapped, timeoutMs, signal);
        }
      : async (method) => {
          if (method === 'mcpServerStatus/list') return { data: [] };
          if (method === 'app/installed') return { apps: [] };
          throw codexDisabledError(`Codex 引擎未启用，无法调用共享连接器接口 ${method}。`);
        };
    return sharedMcpRelay.open({ threadId,
      scheduleCreate: args => collectionContext.run(scope || defaultScope, () => createScheduleFromChat(args, threadId)),
      request: safeRequest, readOnly, subMcpCatalog: !ownerCol ? subMcpCatalog : null, directUpstreams,
      recoverThread: signal => (codexHasMcp && attachedCodexTid
        ? recoverSharedMcpThread(client, attachedCodexTid, registry.getRequest('thread/resume'), signal)
        : Promise.resolve()),
      writable: () => controlState.webWriteEnabled !== false && hostConfig.accessProfile !== 'read',
      policy: async () => {
        const liveCol = resolveCollectionForThreadSync(threadId);
        if (!liveCol) {
          return {
            includeAllChatgptApps: hostConfig.chatgptScope === 'all',
            additionalAccountApps: hostConfig.sharedAccountAppIds,
          };
        }
        return { mcpServers: liveCol.mcpServers, accountApps: liveCol.accountApps,
          closed: collections.operations.has(liveCol.id) };
      },
    });
  },
  getStateDir: () => config.stateDir,
  getNeutralThread: (tid, stateDir) => neutralThreadsFor(stateDir || config.stateDir).get(tid),
  customProvidersFile: path.join(hostConfig.stateDir, 'custom-providers.json'),
  getContextPolicy: () => contextSettings.get(),
  onTurnSettled: ({ threadId, status, collectionScope, preempted }) => {
    if (preempted) return;
    const run = () => { void settleThreadPromptQueue(threadId, status); };
    if (collectionScope) collectionContext.run(collectionScope, run);
    else run();
  },
  onAgyAvailableCommands: ({ commands } = {}) => {
    if (Array.isArray(commands)) pushEvent('agyAvailableCommands', { commands });
  },
  onQueueCommitted: ({ threadId, dispatchedId, clientUserMessageId, queue, collectionScope, steered = false, turnId = '' }) => {
    const publish = () => {
      pushEvent('externalQueueChanged', {
        threadId,
        queue,
        reason: 'dispatched',
        dispatchedId,
        clientUserMessageId,
        ...(steered ? { steered: true } : {}),
        ...(turnId ? { turnId } : {}),
      });
    };
    if (collectionScope) collectionContext.run(collectionScope, publish);
    else publish();
  },
  publishNotification: (message) => {
    observeOfficialPlanLifecycle(message);
    observeRunningTurn(message);
    earlyCompactionController().observe(message);
    if (message.method === 'turn/completed') rateLimits.turnCompleted();
    if (OFFICIAL_PLAN_TERMINAL_METHODS.has(message.method)) applyPendingCollectionChoice();
    pushEvent('notification', message);
  },
  publishServerRequest: (message) => {
    pushEvent('serverRequest', message);
  },
  publishServerRequestsCleared: (ids) => {
    if (Array.isArray(ids) && ids.length) pushEvent('serverRequestsCleared', { ids });
  },
});

// Only provision a missing managed entry. Regular restarts preserve the user's
// model choices without waiting for the bridge or contacting a GPU runtime.
if (externalBridge.customProviders.colabKeyFile && hostConfig.accessProfile !== 'read') {
  void externalBridge.customProviders.provisionColab().catch(error => {
    console.warn('[harness] Could not initialize managed Colab:', error.code || 'unavailable');
  });
}

const engineRegistry = createPlatformEngineRegistry({
  externalBridge,
  codex: {
    getCodexClient: () => collectionContext.getStore()?.client || defaultCodex,
    isEnabled: () => Boolean(hostConfig.codexEnabled),
    isAvailable: () => Boolean(codexAvailable),
    getFatalError: () => scopeState().fatalCodexError || codexUnavailableReason || null,
    getBinary: () => config.codexBin,
    getVersion: () => (codexAvailable ? registry?.version || null : null),
  },
});

function isThreadBusyInCurrentScope(threadId) {
  const id = String(threadId || '').trim();
  if (!id) return false;
  if (externalBridge.activeTurn(id, config.stateDir)) return true;
  return [...scopeState().turns].some((key) => key.startsWith(`${id}:`));
}

const queueDispatchInFlight = new Map();
const queueRechecks = new Map();

async function nativeQueueState(threadId, waitingFor = null) {
  const transport = collectionContext.getStore()?.client || defaultCodex;
  const controller = earlyCompactionController();
  const revision = controller.revision(threadId);
  const state = await readNativeQueueState({
    threadId, waitingFor, registry, transport,
    client: resolveCodexClientForThread(threadId, config.stateDir, transport),
  });
  if (state.status) controller.snapshot(threadId, state, revision);
  return state;
}

// Terminal events normally wake the queue immediately. One fallback per
// workspace/thread covers lost subscriptions and transient read failures.
function scheduleQueueRecheck(key, id, waitingFor = null) {
  clearTimeout(queueRechecks.get(key)?.timer);
  const timer = setTimeout(() => {
    if (queueRechecks.get(key)?.timer !== timer) return;
    void settleThreadPromptQueue(id, 'completed', { automatic: true });
  }, 5000);
  timer.unref();
  queueRechecks.set(key, { timer, waitingFor });
}
const preemptedCodexTurns = new Set();

function uncertainQueueDelivery(error) {
  return error?.scheduleNotDelivered !== true && ['CODEX_RPC_TIMEOUT', 'CODEX_APP_SERVER_EXITED', 'CODEX_WEBSOCKET_DISCONNECTED', 'QUEUE_DELIVERY_UNCONFIRMED'].includes(error?.code);
}

async function commitAcceptedQueueDelivery(threadId, entry, outcome) {
  externalBridge.noteQueueDelivery(threadId, entry, config.stateDir, outcome);
  try { return await externalBridge.commitQueuedPrompt(threadId, entry.id, config.stateDir); }
  catch (error) {
    console.error(`[external-queue] accepted delivery receipt pending thread=${threadId} code=${error.code || 'WRITE_FAILED'}`);
    return { committed: entry, queue: await externalBridge.getQueuedPrompts(threadId, config.stateDir).catch(() => []), persistencePending: true };
  }
}

function nativeCollaborationModeMap() {
  const state = scopeState();
  state.collaborationModeByThread ??= new Map();
  return state.collaborationModeByThread;
}

function nativeCollaborationSnapshots() {
  return scopeState().collaborationModeSnapshots ??= new Map();
}

function normalizeCollaborationModeValue(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const mode = String(raw.mode || '').trim().toLowerCase();
  if (mode !== 'plan' && mode !== 'default') return null;
  const s = raw.settings && typeof raw.settings === 'object' ? raw.settings : {};
  const model = typeof s.model === 'string' && s.model.trim() ? s.model.trim() : null;
  const effortRaw = s.reasoning_effort ?? s.reasoningEffort ?? s.effort ?? null;
  const effort = typeof effortRaw === 'string' && effortRaw.trim() ? effortRaw.trim() : null;
  return {
    mode,
    settings: {
      ...(model ? { model } : {}),
      reasoning_effort: effort,
      developer_instructions: s.developer_instructions ?? null,
    },
  };
}

function recordNativeCollaborationMode(threadId, raw) {
  const id = String(threadId || '').trim();
  if (!id) return null;
  const map = nativeCollaborationModeMap();
  const normalized = normalizeCollaborationModeValue(raw);
  const snapshots = nativeCollaborationSnapshots();
  snapshots.set(id, { value: normalized?.mode === 'plan' ? normalized : null });
  while (snapshots.size > 512) snapshots.delete(snapshots.keys().next().value);
  if (normalized?.mode === 'plan') {
    map.set(id, normalized);
    while (map.size > 512) map.delete(map.keys().next().value);
    return normalized;
  }
  map.delete(id);
  return null;
}

function isMissingRolloutError(error) {
  return /no rollout found|not found|does not exist/i.test(error?.message || '');
}

function hasExternalLedgerThread(ledger) {
  return Boolean(
    ledger
    && !ledger.deleted
    && (ledger.externalTurns?.length || ledger.queuedPrompts?.length || ledger.lastModel || ledger.externalCollaborationMode || ledger.createdAt),
  );
}

async function settleThreadPromptQueue(threadId, status, { targetItemId = '', throwOnError = false, automatic = false } = {}) {
  const id = String(threadId || '').trim();
  if (!id || shuttingDown || externalBridge.shuttingDown) return false;
  const dispatchKey = externalBridge.runKey(id, config.stateDir);
  const running = queueDispatchInFlight.get(dispatchKey);
  if (running) {
    // A terminal event during the probe must win over the older snapshot.
    if (!automatic && !targetItemId) running.terminal = status || 'completed';
    return false;
  }
  const flight = {};
  queueDispatchInFlight.set(dispatchKey, flight);
  const prior = queueRechecks.get(dispatchKey);
  clearTimeout(prior?.timer);
  queueRechecks.delete(dispatchKey);
  let claimed = null;
  try {
    if (isThreadBusyInCurrentScope(id)) return false;
    const normalizedStatus = String(status || 'completed').toLowerCase();
    if (normalizedStatus !== 'completed' && normalizedStatus !== 'success' && normalizedStatus !== 'succeeded') {
      if (!shuttingDown && !externalBridge.shuttingDown) {
        const queue = await externalBridge.getQueuedPrompts(id, config.stateDir);
        if (queue.length) {
          pushEvent('externalQueueChanged', { threadId: id, queue, reason: 'paused' });
        }
      }
      return false;
    }
    // Probe before claiming. A read timeout must not leave a deliveryAttempt
    // in the ledger for a request that was never sent.
    const queue = await externalBridge.getQueuedPrompts(id, config.stateDir);
    if (!queue.length || flight.terminal || !controlState.webWriteEnabled || config.accessProfile === 'read') return false;
    const waitingFor = automatic ? prior?.waitingFor : null;
    let native;
    try {
      native = await nativeQueueState(id, waitingFor);
    } catch (error) {
      if (!prior) console.warn('[external-queue] native status unavailable:', error.code || 'READ_FAILED');
      native = { state: 'unknown' };
    }
    if (flight.terminal || shuttingDown || isThreadBusyInCurrentScope(id)) return false;
    if (native.state === 'paused') {
      pushEvent('externalQueueChanged', { threadId: id, queue, reason: 'paused' });
      return false;
    }
    if (native.state !== 'idle' || officialInputInFlight.has(scheduleThreadKey(id)) || earlyCompactionController().isCompacting(id)) {
      const observed = native.state === 'active' ? { turnId: native.turnId || waitingFor?.turnId } : waitingFor;
      scheduleQueueRecheck(dispatchKey, id, observed);
      return false;
    }
    const { next } = await externalBridge.claimQueuedPrompt(id, config.stateDir, targetItemId);
    if (!next) return false;
    claimed = next;
    const savedThreadModel = modelSettings.get().threads?.[id] || null;
    const effectiveModel = next.model || savedThreadModel?.model || '';
    const effectiveEffort = next.effort || savedThreadModel?.effort || '';
    let queueCollab = normalizeCollaborationModeValue(next.collaborationMode);
    if (!queueCollab) {
      const preLedger = await externalBridge.readLedger(id, config.stateDir, { readonly: true }).catch(() => null);
      const activePlan = preLedger?.externalCollaborationMode?.mode === 'plan'
        ? preLedger.externalCollaborationMode
        : nativeCollaborationModeMap().get(id);
      if (activePlan?.mode === 'plan') {
        queueCollab = {
          mode: 'plan',
          settings: {
            ...(effectiveModel ? { model: effectiveModel } : (activePlan.settings?.model ? { model: activePlan.settings.model } : {})),
            reasoning_effort: effectiveEffort || activePlan.settings?.reasoning_effort || null,
            developer_instructions: null,
          },
        };
      }
    }
    const rawTurnParams = {
      threadId: id,
      input: next.input,
      clientUserMessageId: next.clientUserMessageId,
      ...(effectiveModel ? { model: effectiveModel } : {}),
      ...(effectiveEffort ? { effort: effectiveEffort } : {}),
      ...(next.summary ? { summary: next.summary } : {}),
      ...(next.serviceTierForTurn && !isExternalModel(effectiveModel) && registry.getRequest('turn/start')?.paramsSchema?.properties?.serviceTierForTurn
        ? { serviceTierForTurn: next.serviceTierForTurn } : {}),
      ...(queueCollab ? { collaborationMode: queueCollab } : {}),
    };
    const preparedParams = managedParams('turn/start', rawTurnParams);
    await guardCollectionRequest('turn/start', preparedParams);
    if (flight.terminal || shuttingDown || isThreadBusyInCurrentScope(id) || officialInputInFlight.has(scheduleThreadKey(id))) {
      await externalBridge.releaseQueuedPromptClaim(id, next.id, config.stateDir);
      if (!flight.terminal && !shuttingDown) scheduleQueueRecheck(dispatchKey, id);
      return false;
    }
    const accepted = await requestOfficial('turn/start', preparedParams, null, rawTurnParams.clientUserMessageId);
    const committed = await commitAcceptedQueueDelivery(id, next, { turnId: accepted?.turn?.id || accepted?.id || '' });
    if (committed.committed) {
      pushEvent('externalQueueChanged', {
        threadId: id,
        queue: committed.queue,
        reason: 'dispatched',
        dispatchedId: next.id,
        clientUserMessageId: next.clientUserMessageId,
      });
    }
    return true;
  } catch (error) {
    if (claimed?.id) {
      const released = await externalBridge.releaseQueuedPromptClaim(id, claimed.id, config.stateDir, { uncertain: uncertainQueueDelivery(error) }).catch(() => ({ queue: null }));
      if (!shuttingDown && !externalBridge.shuttingDown && error?.code !== 'QUEUE_ITEM_CANCELLED') {
        console.error(`[external-queue] auto-dispatch failed for thread=${id}: ${error?.message || error}`);
        const queue = Array.isArray(released?.queue)
          ? released.queue
          : await externalBridge.getQueuedPrompts(id, config.stateDir).catch(() => []);
        pushEvent('externalQueueChanged', {
          threadId: id,
          queue,
          reason: 'error',
          error: String(error?.message || error || 'Queue dispatch failed'),
        });
      }
    }
    if (throwOnError) throw error;
    return false;
  } finally {
    queueDispatchInFlight.delete(dispatchKey);
    if (flight.terminal) void settleThreadPromptQueue(id, flight.terminal);
  }
}

async function dispatchQueuedPromptNow(threadId, itemId = '') {
  const id = String(threadId || '').trim();
  if (!id || shuttingDown || externalBridge.shuttingDown) {
    return { dispatched: false, steered: false, turnId: null, queue: [] };
  }
  const queueBefore = await externalBridge.getQueuedPrompts(id, config.stateDir);
  const targetId = String(itemId || '').trim();
  const target = targetId
    ? queueBefore.find((q) => q.id === targetId || q.clientUserMessageId === targetId)
    : queueBefore[0];
  if (!target) {
    const receipt = targetId ? await externalBridge.getQueueDelivery(id, targetId, config.stateDir) : null;
    if (receipt) return { dispatched: true, steered: receipt.steered, turnId: receipt.turnId, duplicate: true, queue: queueBefore };
    return { dispatched: false, steered: false, turnId: null, queue: queueBefore };
  }
  if (target.deliveryStatus === 'unknown') {
    throw Object.assign(new Error('上次投递结果待确认；请核对历史后再处理该排队消息。'), { status: 503, code: 'QUEUE_DELIVERY_UNCONFIRMED' });
  }
  const savedThreadModel = modelSettings.get().threads?.[id] || null;
  const effectiveModel = String(target.model || savedThreadModel?.model || '').trim();
  const effectiveEffort = String(target.effort || savedThreadModel?.effort || '').trim();
  const targetExtEngine = externalBridge.queueEngineForModel(effectiveModel);
  const activeExt = externalBridge.activeTurn(id, config.stateDir);
  if (activeExt) {
    if (targetExtEngine && targetExtEngine === activeExt.engine && !activeExt.isAuthFlowTurn) {
      const steered = await externalBridge.steerActiveTurnFromQueue(
        id,
        target.id,
        config.stateDir,
        { effectiveModel, effectiveEffort, collectionScope: collectionContext.getStore(), expectedTurn: activeExt },
      );
      if (steered?.steered || steered?.duplicate) {
        if (effectiveModel) {
          try { modelSettings.update({ threadId: id, model: effectiveModel, effort: effectiveEffort }); } catch {}
        }
        return {
          dispatched: true,
          steered: Boolean(steered.steered),
          turnId: steered.turnId,
          queue: steered.queue,
        };
      }
      // A same-engine startup gap or a concurrent consume is not a request to
      // interrupt this turn. Keep the original direction queued/confirming.
      return { dispatched: false, steered: false, pending: Boolean(steered?.pending), turnId: activeExt.turnId || null, queue: steered.queue };
    }
    await externalBridge.preemptActiveTurnForQueue(id, config.stateDir);
  } else {
    let activeCodexKey = [...scopeState().turns].find((key) => key.startsWith(`${id}:`));
    if (!activeCodexKey) {
      const native = await nativeQueueState(id);
      if (native.turnId) activeCodexKey = `${id}:${native.turnId}`;
      else if (native.state !== 'idle') {
        throw Object.assign(new Error('暂时无法确认当前轮次，消息仍在排队。'), { status: 409, code: 'QUEUE_TURN_UNKNOWN' });
      }
    }
    const activeCodexTurnId = activeCodexKey ? activeCodexKey.slice(id.length + 1) : '';
    if (activeCodexTurnId) {
      if (!isExternalModel(effectiveModel)) {
        const { next: claimed } = await externalBridge.claimQueuedPrompt(id, config.stateDir, target.id, { method: 'turn/steer', turnId: activeCodexTurnId });
        if (!claimed) {
          const queue = await externalBridge.getQueuedPrompts(id, config.stateDir);
          return { dispatched: false, steered: false, turnId: null, queue };
        }
        try {
          const steerParams = managedParams('turn/steer', {
            threadId: id,
            expectedTurnId: activeCodexTurnId,
            input: claimed.input,
            ...(claimed.clientUserMessageId ? { clientUserMessageId: claimed.clientUserMessageId } : {}),
          });
          await guardCollectionRequest('turn/steer', steerParams);
          await requestOfficial('turn/steer', steerParams, null, claimed.clientUserMessageId);
          const committed = await commitAcceptedQueueDelivery(id, claimed, { turnId: activeCodexTurnId, steered: true });
          if (committed.committed) {
            pushEvent('externalQueueChanged', {
              threadId: id,
              queue: committed.queue,
              reason: 'dispatched',
              dispatchedId: claimed.id,
              clientUserMessageId: claimed.clientUserMessageId,
              steered: true,
              turnId: activeCodexTurnId,
            });
          }
          return {
            dispatched: true,
            steered: true,
            turnId: activeCodexTurnId,
            queue: committed.queue,
          };
        } catch (error) {
          await externalBridge.releaseQueuedPromptClaim(id, claimed.id, config.stateDir, { uncertain: uncertainQueueDelivery(error) }).catch(() => {});
          throw error;
        }
      }
      preemptedCodexTurns.add(activeCodexKey);
      try {
        await requestOfficial('turn/interrupt', { threadId: id, turnId: activeCodexTurnId });
      } catch {
        // ignore if already settled
      }
      scopeState().turns.delete(activeCodexKey);
    }
  }

  const dispatched = await settleThreadPromptQueue(id, 'completed', {
    targetItemId: target.id,
    throwOnError: true,
  });
  const queue = await externalBridge.getQueuedPrompts(id, config.stateDir);
  return {
    dispatched: Boolean(dispatched),
    steered: false,
    turnId: null,
    queue,
  };
}

function applySavedThreadModel(thread) {
  if (!thread || typeof thread !== 'object' || Array.isArray(thread)) return thread;
  const id = String(thread.id || '');
  if (!id) return thread;
  if (typeof thread.cwd === 'string' && thread.cwd.trim()) rememberThreadCwd(id, thread.cwd);
  const ownerCol = typeof collections !== 'undefined' ? resolveCollectionForThreadSync(id, thread.cwd || '') : null;
  const sandboxDesc = !ownerCol ? sandboxSessions.describe(id) : null;
  const saved = modelSettings.get().threads?.[id];
  let next = { ...thread };
  if (ownerCol) {
    next.collectionId = ownerCol.id;
    next.collectionName = ownerCol.name;
  } else {
    delete next.collectionId;
    delete next.collectionName;
  }
  if (sandboxDesc) next.sandbox = sandboxDesc;
  else delete next.sandbox;
  if (!saved) return next;
  if (saved.pinned) {
    next = {
      ...next,
      pinned: true,
      pinnedAt: Number(saved.pinnedAt || saved.updatedAt || 0) || Date.now(),
    };
  }
  if (!saved.model) return next;
  const threadUpdatedMs = Number(thread.updatedAt || 0) > 1e11
    ? Number(thread.updatedAt)
    : Number(thread.updatedAt || 0) * 1000;
  if (!thread.model || saved.updatedAt >= threadUpdatedMs) {
    return {
      ...next,
      model: saved.model,
      ...(saved.effort ? { reasoningEffort: saved.effort } : {}),
    };
  }
  return next;
}

function enrichThreadsWithSavedModels(result) {
  if (!result || typeof result !== 'object') return result;
  const key = ['data', 'threads', 'items'].find((k) => Array.isArray(result[k]));
  if (!key) return result;
  const nextList = result[key].map((item) => applySavedThreadModel(item));
  nextList.sort((a, b) => {
    const pinDiff = (b?.pinned ? 1 : 0) - (a?.pinned ? 1 : 0);
    if (pinDiff !== 0) return pinDiff;
    if (a?.pinned && b?.pinned) {
      const pinTimeDiff = Number(b?.pinnedAt || 0) - Number(a?.pinnedAt || 0);
      if (pinTimeDiff !== 0) return pinTimeDiff;
    }
    return 0;
  });
  return { ...result, [key]: nextList };
}

// Only supplement queries whose scope can be evaluated from local metadata.
const localThreadListParams = new Set(['limit', 'cursor', 'archived', 'sortKey', 'sortDirection', 'cwd', 'searchTerm']);

function matchesSandboxListFilters(thread, entry, params) {
  if (params?.cwd !== undefined && params.cwd !== null && params.cwd !== '') {
    const allowed = (Array.isArray(params.cwd) ? params.cwd : [params.cwd])
      .filter((item) => typeof item === 'string' && item.trim())
      .map((item) => resolvedPath(item));
    if (allowed.length > 0) {
      const targetCwd = resolvedPath(thread.cwd || entry.cwd || config.workspace);
      if (!allowed.includes(targetCwd)) return false;
    }
  }
  if (typeof params?.searchTerm === 'string' && params.searchTerm.trim()) {
    const q = params.searchTerm.trim().toLowerCase();
    if (!String(thread.name || thread.title || '').toLowerCase().includes(q)) return false;
  }
  return true;
}

async function resolveMissingSandboxThread(entry, signal) {
  const ledger = await externalBridge.readLedger(entry.threadId, config.stateDir, { readonly: true }).catch(() => null);
  if (ledger?.deleted || ledger?.archived === true) return null;
  const neutralRec = neutralThreadsFor(config.stateDir).get(entry.threadId);
  if (neutralRec) {
    if (neutralRec.archived) return null;
    const wire = neutralThreadsFor(config.stateDir).toWireThread(neutralRec, {
      active: externalBridge.activeTurn(entry.threadId, config.stateDir),
    });
    const fallbackTitle = entry.cycleTitle || ledger?.threadName || '';
    return (!wire.name && fallbackTitle) ? { ...wire, name: fallbackTitle } : wire;
  }
  let thread = null;
  const codexClient = resolveCodexClientForThread(entry.threadId, config.stateDir);
  if (codexClient) {
    try {
      const readRes = await codexClient.request('thread/read', { threadId: entry.threadId, includeTurns: false }, config.rpcTimeoutMs, signal);
      thread = readRes?.thread || (readRes?.id ? readRes : null);
    } catch (error) {
      if (!isMissingRolloutError(error) && errorStatus(error) !== 404) return null;
    }
  }
  if (thread) {
    if (nativeThreadArchived(thread) === true) return null;
    const fallbackTitle = entry.cycleTitle || ledger?.threadName || '';
    return (!thread.name && fallbackTitle) ? { ...thread, name: fallbackTitle } : thread;
  }
  // Before the first turn the registered sandbox may not have a native rollout yet.
  const fallbackTitle = entry.cycleTitle || ledger?.threadName || (entry.mode === 'cycle' ? 'User' : '日清会话');
  return {
    id: entry.threadId,
    cwd: entry.cwd || ledger?.cwd || config.workspace,
    name: fallbackTitle,
    preview: '',
    createdAt: Math.floor(Number(entry.createdAt || Date.now()) / 1000),
    updatedAt: Math.floor(Number(entry.lastActiveAt || entry.createdAt || Date.now()) / 1000),
    status: { type: 'idle' },
    turns: [],
    archived: false,
  };
}

async function mergeMissingSandboxThreads(result, params, signal) {
  if (!result || typeof result !== 'object') return result;
  const key = ['data', 'threads', 'items'].find((k) => Array.isArray(result[k]));
  if (!key) return result;
  // Official Codex omits 0-turn threads (`has_user_event = 0`) from thread/list,
  // which otherwise hides rotated cycle sandboxes (like User) and fresh sandboxes on reload.
  if (collectionContext.getStore()?.collection || params?.archived || params?.cursor) {
    return result;
  }
  const entries = sandboxSessions.list().filter((entry) => entry?.threadId && !entry?.cleanup);
  if (!entries.length) return result;
  const existingIds = new Set(result[key].map((item) => String(item?.id || '')).filter(Boolean));
  const missing = entries.filter((entry) => !existingIds.has(String(entry.threadId)));
  if (!missing.length) return result;
  const fetched = await Promise.all(missing.map(async (entry) => ({
    entry,
    thread: await resolveMissingSandboxThread(entry, signal),
  })));
  const merged = [...result[key]];
  let added = false;
  for (const { entry, thread } of fetched) {
    if (!thread || !matchesSandboxListFilters(thread, entry, params)) continue;
    merged.push(thread);
    added = true;
  }
  if (!added) return result;
  if (!params?.sortKey || ['updated_at', 'created_at'].includes(params.sortKey)) {
    merged.sort((a, b) => compareThreadRecency(a, b, params));
  }
  return { ...result, [key]: merged };
}

function sendOfficialWithContextPolicy(method, params, signal, collectionPurge = null, historyDetail = '') {
  const controller = earlyCompactionController();
  const contextRevision = controller.revision(params.threadId);
  if (['turn/start', 'turn/steer', 'review/start'].includes(method) && controller.isCompacting(params.threadId)) {
    throw Object.assign(new Error('Context compaction is in progress. Please retry when it finishes.'), { code: 'CONTEXT_COMPACTION_BUSY', status: 409 });
  }
  if (typeof externalBridge === 'undefined') {
    return codex.request(method, params, config.rpcTimeoutMs, signal).then(result => {
      if (method === 'thread/read') controller.snapshot(params.threadId, result, contextRevision);
      return result;
    });
  }
  const neutralStore = neutralThreadsFor(config.stateDir);
  const requestLoaded = (name, input) => requestLoadedThread(collectionContext.getStore()?.client || defaultCodex, name, input, {
    resumeDescriptor: registry.getRequest('thread/resume'), timeoutMs: config.rpcTimeoutMs, signal,
  });
  // Keep the client chosen by this route. Neutral wrappers already map
  // caller-visible ids; only the native rejection/metadata probe use the backing id.
  const requestScopedThread = (client, name, input) => {
    const resolvedNativeId = neutralStore.resolveCodexThreadId(input.threadId);
    return requestLoadedThread(client, name, input, {
      nativeThreadId: resolvedNativeId,
      resumeDescriptor: registry.getRequest('thread/resume'), timeoutMs: config.rpcTimeoutMs, signal,
    });
  };

  return (async () => {
    if (!codexAvailable) {
      if (method === 'account/read') return { account: null, requiresOpenaiAuth: false, engineDisabled: true };
      if (method === 'account/rateLimits/read') return { rateLimits: null, engineDisabled: true };
      if (method === 'account/usage/read') return { usage: null, engineDisabled: true };
      if (method === 'mcpServerStatus/list') return { data: [] };
      if (method === 'skills/list') return listNeutralSharedSkillsSync({ env: process.env, workspace: config.workspace });
      if (method === 'app/installed') return { apps: [] };
    }
    if (method === 'thread/loaded/list') {
      const activeExternalIds = new Set();
      for (const run of externalBridge.activeRuns.values()) {
        if (run?.stateDir === config.stateDir && run?.threadId) activeExternalIds.add(String(run.threadId));
      }
      if (!codexAvailable) return { data: [...activeExternalIds] };
      const nativeLoaded = await codex.request(method, params, config.rpcTimeoutMs, signal);
      const key = ['data', 'threads', 'items'].find((k) => Array.isArray(nativeLoaded?.[k])) || 'data';
      const mapped = (Array.isArray(nativeLoaded?.[key]) ? nativeLoaded[key] : []).map((row) => {
        if (typeof row === 'string') return neutralStore.findByCodexThreadId(row) || row;
        if (row && typeof row === 'object' && row.id) {
          const owner = neutralStore.findByCodexThreadId(row.id);
          return owner ? { ...row, id: owner } : row;
        }
        return row;
      });
      const seen = new Set(mapped.map((row) => (typeof row === 'string' ? row : String(row?.id || ''))).filter(Boolean));
      for (const extId of activeExternalIds) {
        if (!seen.has(extId)) mapped.push(extId);
      }
      return { ...(nativeLoaded && typeof nativeLoaded === 'object' ? nativeLoaded : {}), [key]: mapped };
    }
    if (method === 'model/list') {
      let result = { data: [], nextCursor: null };
      if (codexAvailable) {
        try {
          result = await codex.request(method, params, config.rpcTimeoutMs, signal);
        } catch (error) {
          if (!externalBridge.isEnabled()) throw error;
          result = { data: [], nextCursor: null };
        }
      }
      if (!params?.cursor) {
        const externalModels = externalBridge.listModelsAsync
          ? await externalBridge.listModelsAsync()
          : externalBridge.listModels();
        if (externalModels.length) {
          const key = Array.isArray(result?.data) ? 'data' : (Array.isArray(result?.models) ? 'models' : 'data');
          const existing = Array.isArray(result?.[key]) ? result[key] : [];
          const seen = new Set(existing.map((m) => String(m?.model || m?.id || '')));
          const merged = [...existing, ...externalModels.filter((m) => !seen.has(String(m.model || m.id)))];
          return { ...(result && typeof result === 'object' ? result : {}), [key]: merged };
        }
      }
      return result;
    }
    if (method === 'thread/start') {
      const explicitCollectionId = typeof params.collectionId === 'string' ? params.collectionId.trim() : '';
      if (Object.hasOwn(params, 'collectionId')) delete params.collectionId;
      let targetCollection = null;
      if (explicitCollectionId) {
        targetCollection = collections.getSync(explicitCollectionId);
        if (!targetCollection) throw scopeError('COLLECTION_NOT_FOUND', '找不到目标项目集合。', 404);
      } else if (typeof params.cwd === 'string' && params.cwd.trim()) {
        targetCollection = collections.findForThread('', params.cwd);
      }
      if (targetCollection) {
        if (collections.operations.has(targetCollection.id)) {
          throw scopeError('COLLECTION_BUSY', '该项目集合正在执行管理操作，请稍候重试。', 409);
        }
        fs.mkdirSync(targetCollection.path, { recursive: true, mode: 0o700 });
        if (!params.cwd || collections.findForThread('', params.cwd)?.id !== targetCollection.id) {
          params.cwd = targetCollection.path;
        }
      }
      const requestedModel = typeof params.model === 'string' ? params.model.trim() : '';
      const requestedEffort = externalBridge.resolveCustomReasoningEffort(requestedModel, typeof params.effort === 'string' ? params.effort.trim() : '') || '';
      if (isExternalModel(requestedModel) || !codexAvailable) {
        if (!codexAvailable && requestedModel && !isExternalModel(requestedModel)) {
          throw codexDisabledError('OpenAI Codex 引擎当前未启用，请选择其他可用引擎模型启动会话。');
        }
        let effectiveModel = requestedModel;
        let effectiveEffort = requestedEffort;
        if (!effectiveModel) {
          const externalModels = externalBridge.listModelsAsync
            ? await externalBridge.listModelsAsync()
            : externalBridge.listModels();
          effectiveModel = engineRegistry.pickFallbackModel({
            models: externalModels,
            preferred: modelSettings.get().defaultModel || '',
          });
          if (effectiveModel) {
            effectiveEffort = externalBridge.resolveCustomReasoningEffort(effectiveModel, '') || '';
          }
        }
        const threadCwd = params.cwd || targetCollection?.path || config.workspace;
        const created = neutralStore.create({
          cwd: threadCwd,
          model: effectiveModel || null,
          reasoningEffort: effectiveEffort || null,
          name: typeof params.name === 'string' && params.name.trim() ? params.name.trim() : null,
          collectionId: targetCollection?.id || null,
          projectId: targetCollection?.id || null,
        });
        const newId = created.id;
        if (targetCollection) {
          await collections.attachThread(targetCollection.id, newId);
        }
        rememberThreadCwd(newId, created.cwd);
        if (effectiveModel) {
          try { modelSettings.update({ threadId: newId, model: effectiveModel, effort: effectiveEffort }); } catch { /* ignore */ }
          await externalBridge.setExternalThreadModel(newId, effectiveModel, effectiveEffort || null, config.stateDir);
        }
        await externalBridge.recordThreadMetadata(newId, {
          threadName: created.name,
          cwd: created.cwd,
          createdAt: created.createdAt,
          archived: false,
        }, config.stateDir, { createIfMissing: true });
        return {
          thread: applySavedThreadModel(neutralStore.toWireThread(created)),
        };
      }
      if (targetCollection) {
        await applyCollectionCodexConfig(targetCollection, params);
      }
      const started = await codex.request(method, params, config.rpcTimeoutMs, signal);
      const newId = String(started?.thread?.id || started?.id || '');
      if (newId && targetCollection) {
        await collections.attachThread(targetCollection.id, newId);
        appliedThreadMcpRev.set(newId, { collectionId: targetCollection.id, rev: targetCollection.mcpRevision });
      }
      if (newId && (started?.thread?.cwd || params.cwd)) {
        rememberThreadCwd(newId, started?.thread?.cwd || params.cwd);
      }
      if (newId && requestedModel) {
        try { modelSettings.update({ threadId: newId, model: requestedModel, effort: requestedEffort }); } catch { /* ignore */ }
      }
      if (started?.thread && typeof started.thread === 'object') {
        const decorated = {
          ...started.thread,
          ...(!started.thread.model && requestedModel ? { model: requestedModel } : {}),
          ...(!started.thread.reasoningEffort && requestedEffort ? { reasoningEffort: requestedEffort } : {}),
        };
        return { ...started, thread: applySavedThreadModel(decorated) };
      }
      return started;
    }
    const externalRun = externalBridge.activeTurn(params.threadId, config.stateDir);
    if (method === 'turn/steer') {
      if (externalRun || String(params.expectedTurnId || '').startsWith('turn-ext-')) {
        throw Object.assign(new Error('当前外部引擎不支持运行中调整方向；请等待完成或停止后再发送。'), { status: 409, code: 'EXTERNAL_STEER_UNSUPPORTED' });
      }
      const steerCol = await resolveCollectionForThread(params.threadId, params.cwd);
      if (steerCol) {
        if (collections.operations.has(steerCol.id)) {
          throw scopeError('COLLECTION_BUSY', '该项目集合正在执行管理操作，请稍候重试。', 409);
        }
        attachCollectionTurnMemory('turn/steer', params, steerCol);
      }
      // Never allocate a backing thread for steer. A native cold-thread
      // rejection may resume only the same binding and expected turn.
      const threadCodex = resolveCodexClientForThread(params.threadId, config.stateDir);
      if (!threadCodex) {
        throw Object.assign(new Error('此会话没有可接收追加消息的 Codex 任务。'), { status: 409, code: 'CODEX_STEER_UNAVAILABLE' });
      }
      return requestScopedThread(threadCodex, method, params);
    }
    if (['turn/start', 'review/start', 'thread/delete', 'thread/fork', 'thread/rollback', 'thread/revert'].includes(method) && externalRun) {
      throw Object.assign(new Error('此会话仍在运行，请等待完成或先停止。'), { status: 409, code: 'EXTERNAL_AGENT_BUSY' });
    }
    if (method === 'thread/settings/update' && Object.hasOwn(params, 'model') && !Object.hasOwn(params, 'collaborationMode')) {
      const targetModel = typeof params.model === 'string' ? params.model.trim() : '';
      const targetEffort = externalBridge.resolveCustomReasoningEffort(targetModel, typeof params.effort === 'string' ? params.effort.trim() : '') || '';
      const tid = String(params.threadId || '').trim();
      if (targetModel && tid) {
        try { modelSettings.update({ threadId: tid, model: targetModel, effort: targetEffort }); } catch { /* ignore */ }
      }
      const ledgerBefore = tid ? await externalBridge.readLedger(tid, config.stateDir, { readonly: true }).catch(() => null) : null;
      const hadNativePlan = tid ? nativeCollaborationModeMap().get(tid)?.mode === 'plan' : false;
      const hadExternalPlan = ledgerBefore?.externalCollaborationMode?.mode === 'plan';
      const hadPlanMode = hadNativePlan || hadExternalPlan;
      const isNeutral = Boolean(tid && neutralStore.has(tid));
      const attachedCodexId = isNeutral ? neutralStore.resolveCodexThreadId(tid) : tid;
      if (isExternalModel(targetModel)) {
        if (externalRun) throw Object.assign(new Error('此会话仍在运行，请等待完成或先停止。'), { status: 409, code: 'EXTERNAL_AGENT_BUSY' });
        const keepPlan = hadPlanMode && !isCompanionModel(targetModel);
        if (isNeutral) neutralStore.update(tid, { model: targetModel, reasoningEffort: targetEffort || null });
        await externalBridge.setExternalThreadModel(params.threadId, targetModel, targetEffort || null, config.stateDir, { preservePlanMode: keepPlan });
        if (tid) nativeCollaborationModeMap().delete(tid);
        if (hadNativePlan && !keepPlan && attachedCodexId && codexAvailable && registry.getRequest('thread/settings/update')?.paramsSchema?.properties?.collaborationMode) {
          await requestLoaded(method, { threadId: attachedCodexId, collaborationMode: null }).catch(() => {});
        }
        const nextCollab = keepPlan
          ? { mode: 'plan', settings: { model: targetModel, reasoning_effort: targetEffort || null, developer_instructions: null } }
          : (hadPlanMode ? { mode: 'default', settings: { model: targetModel, reasoning_effort: targetEffort || null, developer_instructions: null } } : null);
        const threadSettings = {
          model: targetModel,
          ...(targetEffort ? { effort: targetEffort } : {}),
          ...(nextCollab ? { collaborationMode: nextCollab } : {}),
        };
        pushEvent('notification', { method: 'thread/settings/updated', params: { threadId: params.threadId, threadSettings } });
        return { threadId: params.threadId, threadSettings };
      }
      if (!codexAvailable) throw codexDisabledError('OpenAI Codex 引擎当前未启用，无法切换到 Codex 模型。');
      if (isNeutral) neutralStore.update(tid, { model: targetModel, reasoningEffort: targetEffort || null });
      await externalBridge.setExternalThreadModel(params.threadId, null, null, config.stateDir);
      if (isNeutral && !attachedCodexId) {
        const syncedCollab = hadPlanMode && targetModel
          ? { mode: 'plan', settings: { model: targetModel, reasoning_effort: targetEffort || null, developer_instructions: null } }
          : null;
        if (syncedCollab) recordNativeCollaborationMode(tid, syncedCollab);
        const threadSettings = {
          model: targetModel,
          ...(targetEffort ? { effort: targetEffort } : {}),
          ...(syncedCollab ? { collaborationMode: syncedCollab } : {}),
        };
        pushEvent('notification', { method: 'thread/settings/updated', params: { threadId: tid, threadSettings, ...(syncedCollab ? { collaborationMode: syncedCollab } : {}) } });
        return { threadId: tid, threadSettings, ...(syncedCollab ? { collaborationMode: syncedCollab } : {}) };
      }
      const codexUpdateParams = attachedCodexId && attachedCodexId !== tid ? { ...params, threadId: attachedCodexId } : params;
      if (hadPlanMode && tid && targetModel && registry.getRequest('thread/settings/update')?.paramsSchema?.properties?.collaborationMode) {
        const syncedCollab = {
          mode: 'plan',
          settings: {
            model: targetModel,
            reasoning_effort: targetEffort || null,
            developer_instructions: null,
          },
        };
        try {
          const synced = await requestLoaded(method, { ...codexUpdateParams, collaborationMode: syncedCollab });
          recordNativeCollaborationMode(tid, syncedCollab);
          return synced;
        } catch (syncError) {
          if (isMissingRolloutError(syncError) && (hasExternalLedgerThread(ledgerBefore) || nativeCollaborationModeMap().has(tid))) {
            recordNativeCollaborationMode(tid, syncedCollab);
            const threadSettings = {
              model: targetModel,
              ...(targetEffort ? { effort: targetEffort } : {}),
              collaborationMode: syncedCollab,
            };
            pushEvent('notification', { method: 'thread/settings/updated', params: { threadId: params.threadId, threadSettings, collaborationMode: syncedCollab } });
            return { threadId: params.threadId, threadSettings, collaborationMode: syncedCollab };
          }
          // Fall back to standard model/effort update if the Codex thread rejects collaborationMode here.
        }
      }
      let res;
      try {
        res = await requestLoaded(method, codexUpdateParams);
      } catch (error) {
        if (isMissingRolloutError(error) && tid && (hasExternalLedgerThread(ledgerBefore) || nativeCollaborationModeMap().has(tid))) {
          const threadSettings = {
            model: targetModel,
            ...(targetEffort ? { effort: targetEffort } : {}),
          };
          pushEvent('notification', { method: 'thread/settings/updated', params: { threadId: params.threadId, threadSettings } });
          return { threadId: params.threadId, threadSettings };
        }
        throw error;
      }
      if (tid && targetModel && hadNativePlan) {
        const cur = nativeCollaborationModeMap().get(tid);
        if (cur) {
          recordNativeCollaborationMode(tid, {
            ...cur,
            settings: { ...(cur.settings || {}), model: targetModel, reasoning_effort: targetEffort || cur.settings?.reasoning_effort || null },
          });
        }
      }
      return res;
    }
    if (method === 'thread/settings/update' && isExternalModel(params.collaborationMode?.settings?.model)) {
      const choice = { ...params.collaborationMode, settings: { ...params.collaborationMode.settings,
        reasoning_effort: externalBridge.resolveCustomReasoningEffort(params.collaborationMode.settings.model, params.collaborationMode.settings.reasoning_effort) || null } };
      if (externalRun) throw Object.assign(new Error('请等待当前任务完成后切换计划模式。'), { status: 409, code: 'EXTERNAL_AGENT_BUSY' });
      if (params.threadId && neutralStore.has(params.threadId)) {
        neutralStore.update(params.threadId, { model: choice.settings.model, reasoningEffort: choice.settings.reasoning_effort || null });
      }
      if (choice.mode === 'plan') {
        await externalBridge.setExternalCollaborationMode(params.threadId, choice, config.stateDir);
      } else {
        await externalBridge.setExternalThreadModel(params.threadId, choice.settings.model, choice.settings.reasoning_effort || null, config.stateDir);
      }
      if (params.threadId) nativeCollaborationModeMap().delete(String(params.threadId));
      try { modelSettings.update({ threadId: String(params.threadId), model: choice.settings.model, effort: choice.settings.reasoning_effort || '' }); } catch { /* ignore */ }
      pushEvent('notification', { method: 'thread/settings/updated', params: { threadId: params.threadId, collaborationMode: choice } });
      return { threadId: params.threadId, collaborationMode: choice };
    }
    if (method === 'thread/settings/update' && Object.hasOwn(params, 'collaborationMode')) {
      if (externalRun) throw Object.assign(new Error('请等待当前任务完成后切换计划模式。'), { status: 409, code: 'EXTERNAL_AGENT_BUSY' });
      const tid = String(params.threadId || '').trim();
      const isNeutral = Boolean(tid && neutralStore.has(tid));
      const attachedCodexId = isNeutral ? neutralStore.resolveCodexThreadId(tid) : tid;
      let result;
      try {
        if ((isNeutral && !attachedCodexId) || !codexAvailable) {
          throw Object.assign(new Error('no rollout found for thread id'), { code: 'NEUTRAL_NO_ROLLOUT' });
        }
        const codexParams = attachedCodexId && attachedCodexId !== tid ? { ...params, threadId: attachedCodexId } : params;
        result = await requestLoaded(method, codexParams);
      } catch (error) {
        if ((error?.code === 'NEUTRAL_NO_ROLLOUT' || isMissingRolloutError(error)) && tid) {
          const extLedger = await externalBridge.readLedger(tid, config.stateDir, { readonly: true }).catch(() => null);
          const hasExt = isNeutral || hasExternalLedgerThread(extLedger) || nativeCollaborationModeMap().has(tid);
          if (!hasExt) throw error;
          const fallbackModel = params.collaborationMode?.settings?.model
            || modelSettings.get().threads?.[tid]?.model
            || neutralStore.get(tid)?.model
            || extLedger?.lastModel
            || extLedger?.externalCollaborationMode?.settings?.model
            || '';
          const fallbackChoice = params.collaborationMode
            ? {
                ...params.collaborationMode,
                settings: {
                  ...(params.collaborationMode.settings || {}),
                  ...(fallbackModel ? { model: fallbackModel } : {}),
                },
              }
            : null;
          if (fallbackChoice?.mode === 'plan') {
            if (isExternalModel(fallbackModel)) {
              await externalBridge.setExternalCollaborationMode(tid, fallbackChoice, config.stateDir);
              nativeCollaborationModeMap().delete(tid);
            } else {
              await externalBridge.clearExternalCollaborationMode(tid, config.stateDir);
              recordNativeCollaborationMode(tid, fallbackChoice);
            }
          } else {
            await externalBridge.clearExternalCollaborationMode(tid, config.stateDir);
            nativeCollaborationModeMap().delete(tid);
          }
          const notifyCollab = fallbackChoice || { mode: 'default', settings: fallbackModel ? { model: fallbackModel, reasoning_effort: null, developer_instructions: null } : {} };
          pushEvent('notification', { method: 'thread/settings/updated', params: { threadId: tid, collaborationMode: notifyCollab } });
          return { threadId: tid, collaborationMode: notifyCollab };
        }
        throw error;
      }
      await externalBridge.clearExternalCollaborationMode(params.threadId, config.stateDir);
      if (tid) recordNativeCollaborationMode(tid, params.collaborationMode);
      if (params.collaborationMode?.settings?.model && tid) {
        try { modelSettings.update({ threadId: tid, model: String(params.collaborationMode.settings.model), effort: String(params.collaborationMode.settings.reasoning_effort || '') }); } catch { /* ignore */ }
      }
      return result;
    }
    if (['thread/fork', 'thread/rollback', 'thread/revert'].includes(method)) {
      const tid = String(params.threadId || '').trim();
      const ledger = await externalBridge.readLedger(tid, config.stateDir, { readonly: true, includeCold: true });
      const neutralRec = tid ? neutralStore.get(tid) : null;
      if (method === 'thread/fork' && (ledger.externalTurns.length || neutralRec)) {
        const inCollection = Boolean(collectionContext.getStore()?.collection);
        const isSandboxThread = Boolean(!inCollection && tid && sandboxSessions.has(tid));
        const hasRolloverHistory = Boolean(tid && archivedTurnsMetadataForThread(tid).length > 0);
        const allTurns = Array.isArray(ledger.externalTurns) ? ledger.externalTurns : [];
        const pureAgyCandidate = Boolean(
          !isSandboxThread
          && !hasRolloverHistory
          && ledger.agySessionId
          && !ledger.dshSessionId
          && !neutralRec?.codexThreadId
          && allTurns.length > 0
          && allTurns.every((t) => String(t?.engine || '').toLowerCase() === 'agy'),
        );
        let hasNativeCodexTurns = false;
        if (pureAgyCandidate && !neutralRec) {
          if (!codexAvailable) {
            hasNativeCodexTurns = true;
          } else {
            try {
              const nativeRead = await codex.request('thread/read', { threadId: tid, includeTurns: true }, config.rpcTimeoutMs, signal);
              const nativeTurns = Array.isArray(nativeRead?.thread?.turns) ? nativeRead.thread.turns : [];
              if (nativeTurns.length > 0) hasNativeCodexTurns = true;
            } catch {
              hasNativeCodexTurns = true;
            }
          }
        }
        if (!pureAgyCandidate || hasNativeCodexTurns) {
          throw Object.assign(new Error('混合引擎会话暂不支持分支或回退，原始记录未改动。'), {
            status: 409,
            code: 'EXTERNAL_HISTORY_OPERATION_UNSUPPORTED',
          });
        }
        const scope = collectionContext.getStore();
        const newThreadId = randomUUID();
        const sourceName = neutralRec?.name || ledger.threadName || null;
        const explicitForkName = typeof params.name === 'string' && params.name.trim()
          ? params.name.trim()
          : (sourceName ? `${sourceName} (分支)` : null);
        const forked = await externalBridge.forkAgyThread({
          lastTurnId: params.lastTurnId,
          sourceThreadId: tid,
          newThreadId,
          cwd: params.cwd || neutralRec?.cwd || ledger.cwd || scope?.project?.path || config.workspace,
          name: explicitForkName,
          preview: neutralRec?.preview || '',
          stateDir: config.stateDir,
          autonomous: autonomousExecutionEnabled(),
          collectionScope: scope,
        });
        const effectiveModel = forked.model || neutralRec?.model || modelSettings.get().threads?.[tid]?.model || null;
        const effectiveEffort = params.lastTurnId ? forked.effort
          : forked.effort || neutralRec?.reasoningEffort || modelSettings.get().threads?.[tid]?.effort || null;
        let created;
        try {
          created = neutralStore.create({
            id: forked.threadId,
            cwd: forked.cwd,
            model: effectiveModel,
            reasoningEffort: effectiveEffort,
            name: forked.name,
            preview: forked.preview,
            collectionId: neutralRec?.collectionId || scope?.collection?.id || null,
            projectId: neutralRec?.projectId || scope?.project?.id || null,
            createdAt: forked.createdAt,
          });
        } catch (error) {
          await externalBridge.deleteLedger(forked.threadId, config.stateDir, scope).catch(() => {});
          throw error;
        }
        if (effectiveModel) {
          try { modelSettings.update({ threadId: created.id, model: effectiveModel, effort: effectiveEffort || '' }); } catch { /* ignore */ }
        }
        if (created.name || created.preview) {
          rememberScopeThreadName(created.id, created.name || '', created.preview || '');
        }
        return {
          thread: applySavedThreadModel(neutralStore.toWireThread(created)),
        };
      }
      if (ledger.externalTurns.length || neutralRec) {
        throw Object.assign(new Error('混合引擎会话暂不支持分支或回退，原始记录未改动。'), { status: 409, code: 'EXTERNAL_HISTORY_OPERATION_UNSUPPORTED' });
      }
    }
    if (method === 'review/start') {
      const tid = String(params.threadId || '');
      const ledger = await externalBridge.readLedger(params.threadId, config.stateDir);
      const activeCollabModel = ledger.externalCollaborationMode?.mode === 'plan'
        ? ledger.externalCollaborationMode?.settings?.model
        : '';
      const savedModel = modelSettings.get().threads?.[tid]?.model || neutralStore.get(tid)?.model || '';
      if (isExternalModel(params.model) || isExternalModel(ledger.lastModel) || isExternalModel(activeCollabModel) || (!params.model && isExternalModel(savedModel))) {
        throw Object.assign(new Error('当前外部引擎不支持官方内置代码审查，请切换回 OpenAI Codex 模型。'), { status: 400, code: 'EXTERNAL_REVIEW_UNSUPPORTED' });
      }
      if (!codexAvailable) throw codexDisabledError('OpenAI Codex 引擎当前未启用，无法执行内置代码审查。');
    }
    if (method === 'turn/start') {
      assertSandboxWritable(params.threadId);
      const tid = String(params.threadId || '');
      const turnCollection = tid ? await resolveCollectionForThread(tid, params.cwd) : null;
      if (turnCollection) {
        if (collections.operations.has(turnCollection.id)) {
          throw scopeError('COLLECTION_BUSY', '该项目集合正在执行管理操作，请稍候重试。', 409);
        }
        attachCollectionTurnMemory('turn/start', params, turnCollection);
      }
      const summaryPreview = promptInputSummary(params.input);
      if (isCompanionModel(params.model)) {
        throw Object.assign(new Error('请从侧栏的伴侣会话中发送消息。'), {
          status: 400, code: 'COMPANION_TOPIC_REQUIRED',
        });
      }
      if (tid) {
        rememberScopeThreadName(tid, '', summaryPreview);
      }
      if (params.model && tid) {
        try { modelSettings.update({ threadId: tid, model: String(params.model), effort: String(params.effort || '') }); } catch { /* ignore */ }
      }
      if (isExternalModel(params.model)) {
        if ([...scopeState().turns].some(key => key.startsWith(`${tid}:`))) throw Object.assign(new Error('此会话仍在运行，请等待完成或先停止。'), { status: 409, code: 'EXTERNAL_AGENT_BUSY' });
        if (tid) nativeCollaborationModeMap().delete(tid);
        if (tid && typeof neutralStore !== 'undefined' && neutralStore.has(tid)) {
          neutralStore.touch(tid, { preview: summaryPreview, model: String(params.model), reasoningEffort: String(params.effort || '') || null });
        }
        const scope = collectionContext.getStore();
        const isSandboxThread = Boolean(!scope?.collection && tid && sandboxSessions.has(tid));
        if (isSandboxThread) sandboxSessions.touch(tid);
        const reservation = await verifyReservedScheduleThread(tid, signal);
        if (reservation) reservation.submitted=true;
        const threadCodex = typeof resolveCodexClientForThread === 'function' ? resolveCodexClientForThread(tid, config.stateDir) : codex;
        return externalBridge.startExternalTurn({
          threadId: tid,
          params,
          codex: threadCodex,
          stateDir: config.stateDir,
          autonomous: autonomousExecutionEnabled(),
          collectionScope: scope,
          suppressRawMemorySpool: isSandboxThread,
        });
      }
      if (typeof codexAvailable !== 'undefined' && !codexAvailable) throw codexDisabledError('OpenAI Codex 引擎当前未启用，请切换到其他可用引擎发送消息。');
      if (!collectionContext.getStore()?.collection && tid) sandboxSessions.touch(tid);
      let targetCodexThreadId = tid;
      if (tid && typeof neutralStore !== 'undefined' && neutralStore.has(tid)) {
        const neutralRec = neutralStore.get(tid);
        if (neutralRec?.codexThreadId) {
          targetCodexThreadId = neutralRec.codexThreadId;
        } else {
          // Lazy Codex attach: allocate a backing Codex sub-thread on demand when a
          // platform-neutral thread switches to a native OpenAI Codex model.
          const attachStart = managedParams('thread/start', {
            cwd: neutralRec?.cwd || params.cwd || config.workspace,
            ...(params.model ? { model: params.model } : {}),
            ...(registry.getRequest('thread/start')?.paramsSchema?.properties?.historyMode
              && registry.getRequest('thread/items/list') && registry.getRequest('thread/turns/list')
              ? { historyMode: 'paginated' } : {}),
          });
          if (turnCollection) {
            await applyCollectionCodexConfig(turnCollection, attachStart);
          }
          const attachedRes = await codex.request('thread/start', attachStart, config.rpcTimeoutMs, signal);
          const createdCodexId = String(attachedRes?.thread?.id || attachedRes?.id || '').trim();
          if (!createdCodexId) throw Object.assign(new Error('未能为混合会话建立 Codex 子会话。'), { status: 502, code: 'CODEX_LAZY_ATTACH_FAILED' });
          if (turnCollection) {
            appliedThreadMcpRev.set(createdCodexId, { collectionId: turnCollection.id, rev: turnCollection.mcpRevision });
          }
          neutralStore.attachCodexThread(tid, createdCodexId);
          targetCodexThreadId = createdCodexId;
        }
        neutralStore.touch(tid, { preview: summaryPreview, model: params.model ? String(params.model) : undefined, reasoningEffort: params.effort !== undefined ? (String(params.effort || '') || null) : undefined });
      }
      if (turnCollection && targetCodexThreadId) {
        await ensureCollectionCodexMcpSynced(turnCollection, targetCodexThreadId, signal);
      }
      const sent = await externalBridge.sendCodexTurn({ threadId: tid, sessionId: targetCodexThreadId, params, stateDir: config.stateDir,
        send: async prepared => {
          const reservation = await verifyReservedScheduleThread(tid, signal);
          const codexPrepared = targetCodexThreadId !== tid ? { ...prepared, threadId: targetCodexThreadId } : prepared;
          if (!reservation) return requestLoaded(method, codexPrepared);
          // Handoff preparation may await disk or provider work. Check the
          // official state at the last send boundary, after that preparation.
          const client = collectionContext.getStore()?.client || defaultCodex;
          reservation.submitted=true;
          // A bound delivery never replays via a load/resume fallback.
          return client.request(method, codexPrepared, config.rpcTimeoutMs, signal);
        } });
      if (tid && Object.hasOwn(params, 'collaborationMode')) {
        recordNativeCollaborationMode(tid, params.collaborationMode);
      }
      if (targetCodexThreadId !== tid && sent && typeof sent === 'object' && sent.turn && typeof sent.turn === 'object' && sent.turn.threadId === targetCodexThreadId) {
        return { ...sent, turn: { ...sent.turn, threadId: tid } };
      }
      return sent;
    }
    if (method === 'turn/interrupt') {
      const interrupted = externalBridge.interruptTurn(params.threadId, params.turnId, config.stateDir);
      if (interrupted) return interrupted;
      const threadCodex = resolveCodexClientForThread(params.threadId, config.stateDir);
      if (!threadCodex) return {};
      return requestScopedThread(threadCodex, method, params);
    }
    if (method === 'thread/read') {
      const readTid = String(params.threadId || '').trim();
      const neutralRec = readTid ? neutralStore.get(readTid) : null;
      const attachedCodexId = neutralRec?.codexThreadId || null;
      let result;
      if (neutralRec && (!attachedCodexId || !codexAvailable)) {
        result = {
          thread: neutralStore.toWireThread(neutralRec, {
            active: externalBridge.activeTurn(readTid, config.stateDir),
          }),
        };
      } else if (!codexAvailable) {
        const fallbackLedger = await externalBridge.readLedger(readTid, config.stateDir, { readonly: true }).catch(() => null);
        if (!hasExternalLedgerThread(fallbackLedger)) {
          throw codexDisabledError('此会话属于已停用的 OpenAI Codex 引擎，且没有本地外部记录。');
        }
        const fallbackCreated = Number(fallbackLedger.createdAt || fallbackLedger.externalTurns?.[0]?.startedAt || Math.floor(Date.now() / 1000));
        result = {
          thread: {
            id: readTid,
            name: fallbackLedger.threadName || null,
            preview: '',
            modelProvider: 'external',
            createdAt: fallbackCreated,
            updatedAt: fallbackCreated,
            status: { type: 'idle' },
            path: null,
            cwd: fallbackLedger.cwd || config.workspace,
            cliVersion: 'external',
            source: 'neutralPlatform',
            historyMode: 'paginated',
            archived: Boolean(fallbackLedger.archived),
            turns: [],
          },
        };
      } else {
        const codexReadParams = attachedCodexId ? { ...params, threadId: attachedCodexId } : params;
        try { result = await requestLoaded(method, codexReadParams); }
        catch (error) {
          if (params.includeTurns && isUnmaterializedNativeHistory(error)) {
            result = await codex.request(method, { ...codexReadParams, includeTurns: false }, config.rpcTimeoutMs, signal);
          } else if (isMissingRolloutError(error)) {
            if (neutralRec) {
              result = {
                thread: neutralStore.toWireThread(neutralRec, {
                  active: externalBridge.activeTurn(readTid, config.stateDir),
                }),
              };
            } else {
              const fallbackLedger = await externalBridge.readLedger(readTid, config.stateDir, { readonly: true }).catch(() => null);
              if (!hasExternalLedgerThread(fallbackLedger)) {
                throw error;
              }
              const fallbackCreated = Number(fallbackLedger.createdAt || fallbackLedger.externalTurns?.[0]?.startedAt || Math.floor(Date.now() / 1000));
              result = {
                thread: {
                  id: readTid,
                  name: fallbackLedger.threadName || null,
                  preview: '',
                  modelProvider: 'openai',
                  createdAt: fallbackCreated,
                  updatedAt: fallbackCreated,
                  status: { type: 'idle' },
                  path: null,
                  cwd: fallbackLedger.cwd || config.workspace,
                  cliVersion: 'external',
                  source: 'appServer',
                  historyMode: 'paginated',
                  turns: [],
                },
              };
            }
          } else {
            throw error;
          }
        }
        if (neutralRec && result?.thread && typeof result.thread === 'object') {
          result = {
            ...result,
            thread: {
              ...result.thread,
              id: readTid,
              origin: 'neutral',
              codexThreadId: attachedCodexId,
              name: neutralRec.name || result.thread.name || null,
              cwd: neutralRec.cwd || result.thread.cwd || config.workspace,
              archived: Boolean(neutralRec.archived),
              createdAt: Math.min(Number(neutralRec.createdAt || Infinity), Number(result.thread.createdAt || Infinity)) || neutralRec.createdAt,
            },
          };
        }
      }
      // Reading persisted history does not subscribe this gateway connection.
      // Keep native events flowing after a Web restart while Codex stays alive.
      const readScope = collectionContext.getStore() || defaultScope;
      let subSettledInWindow = false;
      let subscribedCollaborationMode;
      const beforeSubscription = nativeCollaborationSnapshots().get(readTid);
      const shouldSubscribeCodex = codexAvailable && (!neutralRec || Boolean(attachedCodexId));
      const subTargetThread = attachedCodexId && result?.thread ? { ...result.thread, id: attachedCodexId } : (result?.thread || result);
      const subPromise = shouldSubscribeCodex
        ? ensureLoadedThreadSubscription(collectionContext.getStore()?.client || defaultCodex,
          subTargetThread, registry.getRequest('thread/resume'))
          .then((subRes) => {
            if (readTid && subRes && Object.hasOwn(subRes, 'collaborationMode')) {
              const savedForTid = collectionContext.run(readScope, () => modelSettings.get().threads?.[readTid]?.model || '');
              if (!isExternalModel(savedForTid)) {
                const recorded = collectionContext.run(readScope, () => {
                  if (nativeCollaborationSnapshots().get(readTid) !== beforeSubscription) return nativeCollaborationModeMap().get(readTid) || null;
                  return recordNativeCollaborationMode(readTid, subRes.collaborationMode);
                });
                subscribedCollaborationMode = recorded;
                if (subSettledInWindow) {
                  collectionContext.run(readScope, () => {
                    pushEvent('notification', { method: 'thread/settings/updated', params: { threadId: readTid, threadSettings: { collaborationMode: recorded } } });
                  });
                }
              }
            }
            return subRes;
          })
          .catch(error => {
            // A writer collision must not make readable history disappear. A later
            // read retries subscription; never restart or replay the running turn.
            console.warn(`[thread-subscription] ${params.threadId}: ${error?.code || error?.name || 'failed'}`);
            return null;
          })
        : Promise.resolve(null);
      if (shouldSubscribeCodex && readTid && !nativeCollaborationModeMap().has(readTid) && !(result?.thread?.collaborationMode || result?.collaborationMode)) {
        await Promise.race([
          subPromise,
          new Promise((resolve) => {
            const t = setTimeout(() => { subSettledInWindow = true; resolve(null); }, 400);
            t.unref?.();
          }),
        ]);
      }
      subSettledInWindow = true;
      let augmented = await externalBridge.augmentThreadReadResult(params.threadId, result, params.includeTurns !== false, config.stateDir, collectionContext.getStore());
      if (augmented?.thread && typeof augmented.thread === 'object') {
        augmented = { ...augmented, thread: applySavedThreadModel(augmented.thread) };
      } else if (augmented && typeof augmented === 'object') {
        augmented = applySavedThreadModel(augmented);
      }
      if (augmented && typeof augmented === 'object') {
        const hasNestedThread = Boolean(augmented.thread && typeof augmented.thread === 'object');
        const targetThread = hasNestedThread ? { ...augmented.thread } : { ...augmented };
        if (!isExternalModel(targetThread.model)) {
          const currentMode = nativeCollaborationModeMap().get(readTid);
          if (currentMode) targetThread.collaborationMode = currentMode;
          else if (nativeCollaborationSnapshots().get(readTid)?.value === null || subscribedCollaborationMode === null) targetThread.collaborationMode = null;
        }
        if (!Object.hasOwn(targetThread, 'collaborationMode') && subscribedCollaborationMode === undefined && readTid && !isExternalModel(targetThread.model)) {
          let nativeCollab = nativeCollaborationModeMap().get(readTid) || null;
          if (!nativeCollab && targetThread.status?.type === 'notLoaded' && targetThread.path) {
            const rolloutCollab = await readRecordedRolloutCollaborationMode(targetThread.path);
            if (rolloutCollab?.mode === 'plan') {
              nativeCollab = recordNativeCollaborationMode(readTid, rolloutCollab);
            }
          }
          if (nativeCollab?.mode === 'plan') {
            targetThread.collaborationMode = nativeCollab;
          }
        }
        const archived = neutralRec ? Boolean(neutralRec.archived) : nativeThreadArchived(result?.thread || result);
        if (archived !== null) targetThread.archived = archived;
        const cachedUsage = scopeState().tokenUsageByThread?.get(String(params.threadId || ''));
        applyThreadContextUsage(targetThread, cachedUsage);
        rememberScopeThreadName(targetThread.id || params.threadId, targetThread.name, targetThread.preview);
        augmented = hasNestedThread ? { ...augmented, thread: targetThread } : targetThread;
      }
      controller.snapshot(params.threadId, augmented, contextRevision);
      return augmented;
    }
    if (method === 'thread/turns/list') {
      const threadCodex = resolveCodexClientForThread(params.threadId, config.stateDir);
      return externalBridge.listMergedTurns({
        archived: archivedTurnsMetadataForThread(params.threadId),
        threadId: String(params.threadId || ''),
        params,
        codex: threadCodex ? { request: (m, p) => requestScopedThread(threadCodex, m, p) } : null,
        stateDir: config.stateDir,
      });
    }
    if (method === 'thread/items/list') {
      const threadCodex = resolveCodexClientForThread(params.threadId, config.stateDir);
      const readLegacyItems = threadCodex && codex.transport === 'websocket'
        ? () => legacyHistory.read({
          scope: config.stateDir, serverUrl: codex.serverUrl, experimental: codex.experimental, signal,
          params: { ...params, threadId: threadCodex.nativeThreadId || params.threadId },
          compact: historyDetail === 'interactive',
        }) : null;
      return externalBridge.listMergedItems({
        readLegacyItems, deferLegacy: historyDetail === 'background',
        archivedTurn: archivedTurnByIdForThread(params.threadId, params.turnId),
        threadId: String(params.threadId || ''),
        params,
        codex: threadCodex ? { request: (m, p) => requestScopedThread(threadCodex, m, p) } : null,
        stateDir: config.stateDir,
      });
    }
    if (method === 'thread/searchOccurrences') {
      const threadCodex = resolveCodexClientForThread(params.threadId, config.stateDir);
      return externalBridge.searchMergedOccurrences({
        archivedTurns: archivedSearchTurnsForThread(params.threadId, params.searchTerm),
        threadId: String(params.threadId || ''),
        params,
        codex: threadCodex ? { request: (m, p) => requestScopedThread(threadCodex, m, p) } : null,
        stateDir: config.stateDir,
      });
    }
    if (method === 'thread/compact/start') {
      const compactTid = String(params.threadId || '');
      const threadCodex = resolveCodexClientForThread(params.threadId, config.stateDir);
      const compactResult = await externalBridge.compactThread({
        threadId: compactTid,
        params,
        codex: threadCodex ? { request: (m, p) => threadCodex.request(m, p, config.rpcTimeoutMs, signal) } : null,
        stateDir: config.stateDir,
        collectionScope: collectionContext.getStore(),
        autonomous: autonomousExecutionEnabled(),
      });
      return compactResult;
    }
    if (method === 'thread/delete') {
      const tid = String(params.threadId || '').trim();
      const activeCollection = collectionContext.getStore()?.collection || null;
      const inCollection = Boolean(activeCollection);
      const targetCodexHomes = !inCollection
        ? [hostCodexHome()]
        : (activeCollection?.path ? [path.join(activeCollection.path, 'home', '.codex')] : []);
      const sandboxEntry = !inCollection && tid ? sandboxSessions.get(tid) : null;
      if (sandboxEntry?.cleanup && !sandboxEntry.cleanup.manual) throw Object.assign(new Error('日清轮换正在完成，请稍后删除更新后的会话。'), { status: 409, code: 'SANDBOX_CLEANING' });
      const neutralRec = tid ? neutralStore.get(tid) : null;
      const threadCodex = resolveCodexClientForThread(tid, config.stateDir);
      let preCwd = sandboxEntry?.cwd || neutralRec?.cwd || '';
      if (!preCwd && tid && threadCodex) {
        try {
          const preRead = await threadCodex.request('thread/read', { threadId: tid, includeTurns: false }, config.rpcTimeoutMs, signal);
          preCwd = String(preRead?.thread?.cwd || preRead?.cwd || '');
        } catch { /* ignore */ }
      }
      if (sandboxEntry && !sandboxEntry.cleanup) sandboxSessions.patch(tid, { cleanup: { manual: true, cwd: preCwd } });
      let result = {};
      if (threadCodex) {
        try {
          result = await threadCodex.request(method, params, config.rpcTimeoutMs, signal);
        } catch (error) {
          if (!isMissingRolloutError(error) || /method not found/i.test(error.message)) throw error;
        }
      }
      scopeState().tokenUsageByThread?.delete(tid);
      scopeState().threadNames?.delete(tid);
      if (tid) {
        nativeCollaborationModeMap().delete(tid);
        appliedThreadMcpRev.delete(tid);
        if (neutralRec?.codexThreadId) appliedThreadMcpRev.delete(neutralRec.codexThreadId);
        defaultScope.state.threadCwds?.delete(tid);
        invalidateScheduleNativeThreadExistence(tid);
        if (neutralRec?.codexThreadId) invalidateScheduleNativeThreadExistence(neutralRec.codexThreadId);
      }
      if (tid) modelSettings.update({ threadId: tid, model: null, pinned: false });
      const ledgerDel = await externalBridge.deleteLedger(params.threadId, config.stateDir, collectionContext.getStore(), collectionPurge);
      const resolvedCwd = preCwd || ledgerDel?.cwd || '';
      const extraThreadIds = neutralRec?.codexThreadId ? [neutralRec.codexThreadId] : [];
      if (sandboxEntry && tid) {
        purgePendingSpoolForSessions([tid, ...extraThreadIds, ...(ledgerDel?.sessionIds || [])]);
        await purgeThreadArtifacts({
          threadId: tid,
          extraThreadIds,
          cwd: resolvedCwd,
          sandboxDir: sandboxEntry.sandboxDir,
          attachmentPaths: [...(sandboxEntry.attachmentPaths || []), ...(ledgerDel?.attachmentPaths || [])],
          codexHomes: targetCodexHomes,
          historyAssetsStore: historyAssets(),
          submittedInputsStore: submittedInputs(),
          conversationsStore: conversations,
        });
        await externalBridge.finishLedgerDeletion(tid, config.stateDir);
        sandboxHistory.remove(sandboxEntry.historyKey);
        sandboxSessions.remove(tid);
        pushEvent('sandboxSessionPurged', { threadId: tid, manual: true });
      } else if (tid) {
        await purgeThreadArtifacts({
          threadId: tid,
          extraThreadIds,
          cwd: resolvedCwd,
          sandboxDir: null,
          // The collection-wide pass resolves shared attachments before deletion.
          attachmentPaths: collectionPurge ? [] : ledgerDel?.attachmentPaths || [],
          codexHomes: targetCodexHomes,
          historyAssetsStore: historyAssets(),
          submittedInputsStore: submittedInputs(),
          conversationsStore: null,
        });
        if (!inCollection && !collectionPurge && resolvedCwd) {
          await conversations.cleanupOrdinaryDirectoryOnDelete(resolvedCwd);
        }
        {
          const roLinks = rolloverLinkStore(config.stateDir);
          const roKey = roLinks.historyKey(tid);
          if (roKey) {
            rolloverHistoryStore(config.stateDir).remove(roKey);
            roLinks.remove(tid);
          }
        }
        await externalBridge.finishLedgerDeletion(tid, config.stateDir);
      }
      if (neutralRec && !collectionPurge) neutralStore.remove(tid);
      if (tid && !collectionPurge) await collections.detachThread(tid, { deleted: true });
      return result;
    }
    if (method === 'thread/name/set') {
      const tid = String(params.threadId || '').trim();
      const isNeutral = Boolean(tid && neutralStore.has(tid));
      const threadCodex = resolveCodexClientForThread(tid, config.stateDir);
      let result = {};
      if (isNeutral) {
        neutralStore.rename(tid, params.name);
        if (threadCodex) {
          await threadCodex.request(method, params, config.rpcTimeoutMs, signal).catch(() => {});
        }
      } else if (threadCodex) {
        result = await threadCodex.request(method, params, config.rpcTimeoutMs, signal);
      } else {
        const ledger = await externalBridge.readLedger(tid, config.stateDir, { readonly: true }).catch(() => null);
        if (!hasExternalLedgerThread(ledger)) throw codexDisabledError('OpenAI Codex 引擎当前未启用，无法重命名原生 Codex 会话。');
      }
      rememberScopeThreadName(params.threadId, params.name);
      await externalBridge.recordThreadMetadata(params.threadId, { threadName: params.name }, config.stateDir);
      return result;
    }
    if (method === 'thread/archive' || method === 'thread/unarchive') {
      const tid = String(params.threadId || '').trim();
      const archived = method === 'thread/archive';
      const isNeutral = Boolean(tid && neutralStore.has(tid));
      const threadCodex = resolveCodexClientForThread(tid, config.stateDir);
      let result = {};
      if (isNeutral) {
        neutralStore.setArchived(tid, archived);
        if (threadCodex) {
          await threadCodex.request(method, params, config.rpcTimeoutMs, signal).catch(() => {});
        }
      } else if (threadCodex) {
        result = await threadCodex.request(method, params, config.rpcTimeoutMs, signal);
      } else {
        const ledger = await externalBridge.readLedger(tid, config.stateDir, { readonly: true }).catch(() => null);
        if (!hasExternalLedgerThread(ledger)) throw codexDisabledError('OpenAI Codex 引擎当前未启用，无法修改原生 Codex 会话归档状态。');
      }
      await externalBridge.recordThreadMetadata(params.threadId, { archived }, config.stateDir);
      return result;
    }
    if (method === 'thread/list') {
      const activeTurnFor = (id) => externalBridge.activeTurn(id, config.stateDir);
      const discoverMissing = Object.keys(params).every(key => localThreadListParams.has(key));
      let baseResult;
      if (codexAvailable) {
        try {
          baseResult = await codex.request(method, params, config.rpcTimeoutMs, signal);
        } catch (error) {
          if (codex.isReady()) throw error;
          baseResult = { data: [], nextCursor: null };
        }
        // Some native runtimes accept includedThreadIds but return unfiltered rows.
        // Keep their pagination cursor so a match on a later page can still be reached.
        if (Array.isArray(params.includedThreadIds)) {
          const included = new Set(params.includedThreadIds);
          const key = ['data', 'threads', 'items'].find(k => Array.isArray(baseResult?.[k]));
          if (key) {
            baseResult[key] = baseResult[key].filter(row => {
              const owner = neutralStore.findByCodexThreadId(row?.id);
              return included.has(row?.id) || (owner && included.has(owner));
            });
            if (!included.size) baseResult.nextCursor = null;
          }
        }
        const includeNeutral = Object.keys(params).every(key => localThreadListParams.has(key) || key === 'includedThreadIds');
        baseResult = neutralStore.mergeIntoListResult(baseResult, params, { activeTurnFor, includeNeutral });
      } else {
        baseResult = neutralStore.list(params, { activeTurnFor, paginate: true });
      }
      const enriched = await externalBridge.enrichThreadListResult(baseResult, params, config.stateDir, {
        discoverMissing,
        codex: codexAvailable ? { request: (m, p) => codex.request(m, p, config.rpcTimeoutMs, signal) } : null,
      });
      const mergedSandbox = discoverMissing ? await mergeMissingSandboxThreads(enriched, params, signal) : enriched;
      const merged = discoverMissing ? await mergeMissingCollectionThreads(mergedSandbox, params, signal) : mergedSandbox;
      const resultKey = ['data', 'threads', 'items'].find((k) => Array.isArray(merged?.[k]));
      if (resultKey) {
        for (const thread of merged[resultKey]) {
          if (thread?.id) rememberScopeThreadName(thread.id, thread.name, thread.preview);
        }
      }
      // The native list query is authoritative for its archive partition;
      // selected-thread snapshots must not override that partition in the UI.
      return enrichThreadsWithSavedModels(resultKey
        ? { ...merged, [resultKey]: merged[resultKey].map(thread => ({ ...thread, archived: Boolean(params.archived) })) }
        : merged);
    }
    if (method === 'thread/resume') {
      const nextParams = { ...params };
      const resumeTid = String(nextParams.threadId || '').trim();
      if (isExternalModel(nextParams.model)) delete nextParams.model;
      const neutralRec = resumeTid ? neutralStore.get(resumeTid) : null;
      const attachedCodexId = neutralRec?.codexThreadId || null;
      const buildNeutralResume = async () => {
        const fallbackLedger = await externalBridge.readLedger(resumeTid, config.stateDir, { readonly: true }).catch(() => null);
        const nativePlan = nativeCollaborationModeMap().get(resumeTid) || null;
        if (!neutralRec && !hasExternalLedgerThread(fallbackLedger) && !nativePlan) return null;
        const savedThreadModel = modelSettings.get().threads?.[resumeTid]?.model || '';
        const effectiveFallbackModel = savedThreadModel || neutralRec?.model || fallbackLedger?.lastModel || '';
        const extCollab = fallbackLedger?.externalCollaborationMode?.mode === 'plan'
          ? fallbackLedger.externalCollaborationMode
          : (!isExternalModel(effectiveFallbackModel) ? nativePlan : null);
        const wire = neutralRec
          ? neutralStore.toWireThread(neutralRec, { active: externalBridge.activeTurn(resumeTid, config.stateDir) })
          : {
              id: resumeTid,
              name: fallbackLedger?.threadName || null,
              preview: '',
              modelProvider: 'openai',
              createdAt: Number(fallbackLedger?.createdAt || Math.floor(Date.now() / 1000)),
              updatedAt: Number(fallbackLedger?.updatedAt || fallbackLedger?.createdAt || Math.floor(Date.now() / 1000)),
              status: { type: 'idle' },
              path: null,
              cwd: fallbackLedger?.cwd || config.workspace,
              cliVersion: 'external',
              source: 'appServer',
              turns: [],
            };
        return {
          thread: applySavedThreadModel({
            ...wire,
            ...(effectiveFallbackModel ? { model: effectiveFallbackModel } : {}),
          }),
          ...(extCollab ? { collaborationMode: extCollab } : {}),
        };
      };
      if ((neutralRec && (!attachedCodexId || !codexAvailable)) || !codexAvailable) {
        const fallback = await buildNeutralResume();
        if (fallback) return fallback;
        throw codexDisabledError('OpenAI Codex 引擎当前未启用，无法恢复原生 Codex 会话。');
      }
      const codexResumeParams = attachedCodexId ? { ...nextParams, threadId: attachedCodexId } : nextParams;
      const resumeCollection = await resolveCollectionForThread(resumeTid, nextParams.cwd || neutralRec?.cwd || '');
      if (resumeCollection) await applyCollectionCodexConfig(resumeCollection, codexResumeParams);
      const resumeProps = registry.getRequest('thread/resume')?.paramsSchema?.properties || {};
      if (!codexResumeParams.model && resumeProps.model && codexResumeParams.threadId && registry.getRequest('thread/read')) {
        try {
          const readRes = await codex.request('thread/read', { threadId: codexResumeParams.threadId, includeTurns: false }, config.rpcTimeoutMs, signal);
          const rawThread = readRes?.thread || readRes;
          let recordedModel = rawThread?.path ? await readRecordedRolloutModel(rawThread.path) : '';
          if (!recordedModel) {
            const candidate = typeof rawThread?.model === 'string' ? rawThread.model.trim() : '';
            if (candidate && !isExternalModel(candidate)) recordedModel = candidate;
          }
          if (recordedModel) codexResumeParams.model = recordedModel;
        } catch {
          // Best-effort recorded model resolution
        }
      }
      try {
        const resumed = await codex.request(method, codexResumeParams, config.rpcTimeoutMs, signal);
        if (resumeCollection) {
          appliedThreadMcpRev.set(codexResumeParams.threadId, { collectionId: resumeCollection.id, rev: resumeCollection.mcpRevision });
        }
        if (resumeTid && resumed?.collaborationMode !== undefined) {
          recordNativeCollaborationMode(resumeTid, resumed.collaborationMode);
        }
        if (resumed?.thread && typeof resumed.thread === 'object') {
          const remapped = neutralRec
            ? { ...resumed.thread, id: resumeTid, origin: 'neutral', codexThreadId: attachedCodexId, name: neutralRec.name || resumed.thread.name || null, cwd: neutralRec.cwd || resumed.thread.cwd }
            : resumed.thread;
          return { ...resumed, thread: applySavedThreadModel(remapped) };
        }
        return resumed;
      } catch (error) {
        if (isMissingRolloutError(error) && resumeTid) {
          const fallback = await buildNeutralResume();
          if (fallback) return fallback;
        }
        throw error;
      }
    }
    if (method === 'thread/unsubscribe') {
      const threadCodex = resolveCodexClientForThread(params.threadId, config.stateDir);
      if (!threadCodex) return {};
      const result = await threadCodex.request(method, params, config.rpcTimeoutMs, signal);
      const resolvedUnsubId = neutralStore.resolveCodexThreadId(params.threadId) || params.threadId;
      forgetThreadSubscription(collectionContext.getStore()?.client || defaultCodex, resolvedUnsubId);
      return result;
    }
    if (method === 'thread/settings/update') {
      const tid = String(params.threadId || '').trim();
      const isNeutral = Boolean(tid && neutralStore.has(tid));
      const attachedCodexId = isNeutral ? neutralStore.resolveCodexThreadId(tid) : tid;
      if ((isNeutral && !attachedCodexId) || !codexAvailable) {
        if (isNeutral) return { threadId: tid, threadSettings: {} };
        const extLedger = await externalBridge.readLedger(tid, config.stateDir, { readonly: true }).catch(() => null);
        if (hasExternalLedgerThread(extLedger) || nativeCollaborationModeMap().has(tid)) {
          return { threadId: tid, threadSettings: {} };
        }
        throw codexDisabledError('OpenAI Codex 引擎当前未启用，无法更新原生 Codex 会话设置。');
      }
      try {
        const codexParams = attachedCodexId && attachedCodexId !== tid ? { ...params, threadId: attachedCodexId } : params;
        return await requestLoaded(method, codexParams);
      } catch (error) {
        if (isMissingRolloutError(error) && tid) {
          const extLedger = await externalBridge.readLedger(tid, config.stateDir, { readonly: true }).catch(() => null);
          if (isNeutral || hasExternalLedgerThread(extLedger) || nativeCollaborationModeMap().has(tid)) {
            return { threadId: tid, threadSettings: {} };
          }
        }
        throw error;
      }
    }
    if (!codexAvailable) {
      throw codexDisabledError(`OpenAI Codex 引擎当前未启用，无法调用 ${method}。`);
    }
    return codex.request(method, params, config.rpcTimeoutMs, signal);
  })();
}
const scopeState = () => (collectionContext.getStore() || defaultScope).state;
// The account's rate limits for the sidebar meter. Every collection runtime signs in with the same account, so their
// turns and notifications feed this monitor too, but every read goes through the default runtime.
const rateLimits = new RateLimitMonitor({
  read: () => (codexAvailable ? defaultCodex.request('account/rateLimits/read', {}, config.rpcTimeoutMs) : Promise.resolve({ rateLimits: null })),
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
const googleMonitor = createGoogleMonitor();
externalBridge.customProviders.readColabRuntime = async () => {
  const response = await googleMonitor.request('/colab-monitor/status', { readinessOnly: true, timeoutMs: 4000 });
  return response.json();
};
const gcloudMonitor = createGcloudMonitor({ googleMonitor, stateDir: hostConfig.stateDir });
const deepseekMonitor = createDeepSeekMonitor({
  apiKey: () => externalBridge.customProviders.officialKey(),
  stateDir: hostConfig.stateDir,
});
const vercelMonitor = createVercelMonitor({
  provider: () => findVercelProvider(externalBridge.customProviders.listSync()),
  stateDir: hostConfig.stateDir,
});
const billingMonitorWarmupTimer = setTimeout(() => {
  void Promise.allSettled([
    gcloudMonitor.refresh(),
    deepseekMonitor.refresh(),
    vercelMonitor.refresh(),
  ]);
}, 2_500);
billingMonitorWarmupTimer.unref?.();
const billingMonitorPeriodicTimer = setInterval(() => {
  if (sseClients.size <= 0) return;
  void Promise.allSettled([
    gcloudMonitor.refresh(),
    deepseekMonitor.refresh(),
    vercelMonitor.refresh(),
  ]);
}, 5 * 60_000);
billingMonitorPeriodicTimer.unref?.();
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
const scheduleThreadReservations = new Map();
const officialInputInFlight = new Map();
function scheduleThreadKey(threadId) {
  return JSON.stringify([collectionContext.getStore()?.collection?.id || '',String(threadId || '')]);
}
async function verifyReservedScheduleThread(threadId, signal) {
  const reservation = scheduleThreadReservations.get(scheduleThreadKey(threadId));
  if (!reservation) return null;
  try {
    let currentThread;
    if (reservation.readNeutral) {
      currentThread = await reservation.readNeutral();
    } else {
      const client = collectionContext.getStore()?.client || defaultCodex;
      const result = await client.request('thread/read',{threadId,includeTurns:false},10000,signal);
      currentThread = result?.thread;
    }
    const current = checkScheduleTarget(currentThread,threadId,{idle:true,busy:isThreadBusyInCurrentScope(threadId)});
    if (resolvedPath(current.cwd) !== resolvedPath(reservation.cwd)) throw scopeError('SCHEDULE_TARGET_CHANGED','目标会话工作目录已改变，本次未发送。',409);
    assertSandboxWritable(threadId);
    return reservation;
  } catch (error) {
    // This read/validation runs before either provider receives input. A read
    // timeout is a definite unsent slot, not an ambiguous turn/start receipt.
    error.scheduleNotDelivered=true;
    throw error;
  }
}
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

async function sendOfficialTracked(method, params, signal, historyDetail = '') {
  const inputKey = ['turn/start','review/start'].includes(method) && params.threadId ? scheduleThreadKey(params.threadId) : '';
  if (inputKey) officialInputInFlight.set(inputKey,(officialInputInFlight.get(inputKey) || 0)+1);
  let result;
  try { result = await sendOfficialWithContextPolicy(method, params, signal, null, historyDetail); }
  finally {
    if (inputKey) {
      const count = officialInputInFlight.get(inputKey)-1;
      if (count) officialInputInFlight.set(inputKey,count); else officialInputInFlight.delete(inputKey);
    }
  }
  // An accepted start is also durable evidence when the start notification was
  // missed. This never replays a prompt or declares completion from an ACK.
  if (taskNotifications && ['turn/start','review/start'].includes(method) && result?.turn?.id) {
    taskNotifications.observe({method:'turn/started',params:{threadId:params.threadId,turn:result.turn}},collectionContext.getStore()?.collection?.id || '');
  }
  return result;
}

async function requestOfficial(method, params, signal = null, clientRequestId = '', historyDetail = '') {
  if (['turn/start','review/start'].includes(method) && params.threadId) {
    const reservation = scheduleThreadReservations.get(scheduleThreadKey(params.threadId));
    if (reservation && reservation.runId !== clientRequestId)
      throw scopeError('SCHEDULE_TARGET_BUSY','此会话正在派发定时任务，请稍后发送；本次消息未提交。',409);
  }
  if (taskNotifications && ['turn/start','turn/steer','review/start'].includes(method) && params.threadId) {
    const title = scopeState().threadNames?.get(String(params.threadId));
    taskNotifications?.watch(collectionContext.getStore()?.collection?.id || '', String(params.threadId), title?.explicit ? title.title : '', isExternalModel(params.model || modelSettings.get().threads?.[params.threadId]?.model) ? 'external' : 'codex');
  }
  const key = turnStartDedupeKey(method, params, clientRequestId);
  if (!key) return sendOfficialTracked(method, params, signal, historyDetail);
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
  const entry = { expiresAt: now + TURN_START_DEDUPE_TTL_MS, fingerprint, promise: sendOfficialTracked(method, params) };
  turnStartDedupe.set(key, entry);
  pruneTurnStartDedupe(now);
  try { return await entry.promise; }
  catch (error) {
    // An upstream timeout/disconnection does not prove rejection. Keep that
    // uncertain result reserved; retrying its ID must not submit a new Turn.
    if ((error.scheduleNotDelivered === true || !['CODEX_RPC_TIMEOUT', 'CODEX_APP_SERVER_EXITED', 'CODEX_WEBSOCKET_DISCONNECTED'].includes(error.code)) && turnStartDedupe.get(key) === entry) turnStartDedupe.delete(key);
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

function toEpochMs(value) {
  const ms = timestampMs(value);
  return ms > 0 ? Math.round(ms) : null;
}

function promptInputSummary(input) {
  if (typeof input === 'string') return input;
  if (!Array.isArray(input)) return '';
  for (const part of input) {
    if (typeof part === 'string' && part.trim()) return part;
    if (part && typeof part === 'object' && typeof part.text === 'string' && part.text.trim()) return part.text;
  }
  return '';
}

function rememberScopeThreadName(threadId, name, fallbackPreview = '', state = scopeState()) {
  const id = String(threadId || '').trim();
  const map = state?.threadNames;
  if (!id || !(map instanceof Map)) return;
  const cleanName = typeof name === 'string' ? stripHandoffBlocks(name).replace(/\s+/g, ' ').trim().slice(0, 80) : '';
  const cleanFallback = typeof fallbackPreview === 'string' ? stripHandoffBlocks(fallbackPreview).replace(/\s+/g, ' ').trim().slice(0, 80) : '';
  const prev = map.get(id);
  if (cleanName) {
    map.delete(id);
    map.set(id, { title: cleanName, explicit: true });
    try { schedules?.renameTarget(collectionContext.getStore()?.collection?.id || '',id,cleanName); }
    catch (error) { console.error('[schedules] target title update:',error.message); }
  } else if (cleanFallback && !prev?.explicit) {
    map.delete(id);
    map.set(id, { title: cleanFallback, explicit: false });
  }
  while (map.size > 512) map.delete(map.keys().next().value);
}

// Remember turns from their official start until a terminal event. This is
// the gateway's own evidence that a collection runtime is busy, so an MCP
// choice change never stops a running conversation.
function observeRunningTurn(message) {
  const { threadId, key } = officialPlanIdentity(message);
  if (threadId && message?.method === 'thread/tokenUsage/updated') {
    const usage = message.params?.tokenUsage || message.params?.usage;
    const store = scopeState().tokenUsageByThread;
    const incoming = indexContextUsage(usage);
    if (store instanceof Map && Object.keys(incoming).length) {
      const bucket = Object.assign(indexContextUsage(store.get(threadId)), incoming);
      store.delete(threadId);
      store.set(threadId, bucket);
      while (store.size > 256) store.delete(store.keys().next().value);
    }
  } else if (threadId && (message?.method === 'thread/reverted' || message?.method === 'thread/deleted')) {
    scopeState().tokenUsageByThread?.delete(threadId);
  }
  if (!key) return;
  const inCollectionScope = Boolean(collectionContext.getStore()?.collection);
  if (message.method === 'turn/started') {
    if (threadId && !inCollectionScope) sandboxSessions.touch(threadId);
    scopeState().turns.add(key);
    scopeState().turnStartedAt?.set(key, toEpochMs(message.params?.turn?.startedAt ?? message.params?.startedAt) || Date.now());
  }
  else if (OFFICIAL_PLAN_TERMINAL_METHODS.has(message.method)) {
    if (threadId && !inCollectionScope) sandboxSessions.touch(threadId, Date.now(), { force: true });
    scopeState().turns.delete(key);
    scopeState().turnStartedAt?.delete(key);
    const turnIdStr = String(message.params?.turnId || message.params?.turn?.id || '');
    if (threadId && !turnIdStr.startsWith('turn-ext-') && !preemptedCodexTurns.delete(key)) {
      const rawStatus = String(
        message.params?.status
        || message.params?.turn?.status
        || (message.method === 'turn/completed' && !message.params?.error && !message.params?.turn?.error ? 'completed' : 'interrupted'),
      );
      const activeScope = collectionContext.getStore();
      setImmediate(() => {
        if (activeScope) collectionContext.run(activeScope, () => { void settleThreadPromptQueue(threadId, rawStatus); });
        else void settleThreadPromptQueue(threadId, rawStatus);
      });
    }
  }
}

function applyPendingCollectionChoice() {
  // Unified local collections sync per-thread MCP overrides lazily via
  // appliedThreadMcpRev on the next turn without restarting Codex.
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
  if (/\/(list|listVoices|read|status|installed|detect|searchOccurrences)$/.test(name) || /^(model\/list|account\/read|config\/read|configRequirements\/read|server\/diagnostics)$/.test(name)) return 'read';
  if (/\/(delete|uninstall|revoke|terminate)$/.test(name) || /^command\/exec(?:\/|$)/.test(name) || /^config\/(value\/write|batchWrite)$/.test(name)) return 'danger';
  if (/^(thread\/(name\/set|metadata\/update|goal\/(set|clear)))$/.test(name)) return 'write';
  if (/\/(create|update|write|install|import|move|start|stop|resume|fork|interrupt|enable|disable|call|upload|login|logout|archive|unarchive|appendAudio|appendSpeech|appendText)$/.test(name)) return 'write';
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
  'protocolMismatch', 'externalQueueChanged',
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

function collectionEventPayload(_type, payload) {
  return payload;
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

const pendingReviewPushes = new Map();
const pendingServerRequestPushes = new Map();
const requestPushKey = (scope, id) => JSON.stringify([scope, String(id)]);
function resolveTrackedRequest(id, scope, fallback) {
  if (!taskNotifications || id == null) return;
  const key = requestPushKey(scope, id);
  const request = pendingServerRequestPushes.get(key) || fallback;
  pendingServerRequestPushes.delete(key);
  if (request) taskNotifications.resolveRequest(request, scope);
}

function pushEvent(type, payload) {
  const scope = collectionContext.getStore();
  const id = scope?.collection?.id || '';
  if (type === 'notification' && ['turn/started','item/completed','turn/completed'].includes(payload?.method)) {
    indexConversationFiles('notification', payload);
    // Unattended schedules may never open a history page. Retire only
    // positively echoed client IDs, just as a history read would.
    const items = payload.method === 'item/completed' ? [payload.params?.item] : payload.params?.turn?.items;
    if (Array.isArray(items) && items.some(item => item?.type === 'userMessage')) {
      const threadId = messageThreadId(payload);
      const project = id ? (scope.project?.path || collectionEventProjectPath(scope, payload)) : '';
      if (threadId && (!id || project)) {
        void submittedInputs(project).present('thread/items/list', { threadId }, { data: items })
          .catch(error => console.warn('[submitted-inputs] live receipt:', error.code || error.name));
      }
    }
  }
  if (type === 'notification' && schedules && payload?.method?.startsWith('turn/')) {
    try { schedules.observe(id,payload); }
    catch (e) { console.error('[schedules] terminal event:',e.message); }
  }
  if (type === 'notification' && taskNotifications) {
    const title = scopeState().threadNames?.get(String(payload?.params?.threadId || ''));
    taskNotifications.observe(payload, id, title?.explicit ? title.title : '');
  }
  if (type === 'serverRequest' && taskNotifications) {
    const reqThreadId = messageThreadId(payload);
    const title = reqThreadId ? scopeState().threadNames?.get(String(reqThreadId)) : null;
    const approval = payload?.params?.companionApproval;
    const review = approval?.verified && pendingReviewPushes.get(approval.provider + ':' + approval.threadId);
    taskNotifications.observeRequest(payload, id, title?.explicit ? title.title : '',
      review && review.turnId === approval.turnId ? review.beforePush : undefined);
    if (payload?.id !== undefined && payload?.id !== null) {
      pendingServerRequestPushes.set(requestPushKey(id, payload.id), payload);
      while (pendingServerRequestPushes.size > 128) {
        pendingServerRequestPushes.delete(pendingServerRequestPushes.keys().next().value);
      }
    }
  }
  if (type === 'serverRequestsCleared' && taskNotifications && Array.isArray(payload?.ids)) {
    for (const reqId of payload.ids) resolveTrackedRequest(reqId, id);
  }
  if (type === 'notification' && payload?.method === 'serverRequest/resolved') {
    resolveTrackedRequest(payload.params?.requestId ?? payload.params?.id, id);
  }
  let sharedFrame = null;
  for (const [res, client] of sseClients) {
    if (type !== 'controlChanged' && type !== 'modelSettingsChanged' && type !== RATE_LIMIT_EVENT && type !== 'jarvisEvent' && type !== 'jarvisProactive' && type !== 'dotsEvent' && client.collectionId !== id) continue;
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
    if (message.params?.tool === scheduleTool.name && message.params.namespace == null && config.experimental) {
      let result;
      try {
        const value = await createScheduleFromChat(message.params.arguments, message.params.threadId);
        result = { success:true, contentItems:[{type:'inputText',text:JSON.stringify(value)}] };
      } catch (e) { result = { success:false, contentItems:[{type:'inputText',text:e.message}] }; }
      codex.respond(message.id,result);
      requestOwnerMap(collectionContext.getStore())?.delete(String(message.id));
      return true;
    }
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

let startupQueueRecoveryDone = false;

function remapFromAttachedCodex(message) {
  const rawTid = messageThreadId(message);
  if (!rawTid) return message;
  const ownerNeutralId = neutralThreadsFor(config.stateDir).findByCodexThreadId(rawTid);
  return ownerNeutralId ? remapMessageThreadId(message, rawTid, ownerNeutralId) : message;
}

function bindCodexEvents(client, scope) {
  const on = (event, handler) => client.on(event, (...args) => collectionContext.run(scope, () => handler(...args)));
on('serverRequest', (message) => {
  const original = message;
  message = remapFromAttachedCodex(message);
  if (collectionContext.getStore()?.collection) requestOwnerPath(scope, message);
  if (!registry.getServerRequest(message.method)) {
    pushEvent('protocolMismatch', { direction: 'serverRequest', method: message.method, threadId: messageThreadId(message) || null });
    rejectUnknownServerRequest(message);
    return;
  }
  if (MACHINE_ONLY_SERVER_REQUESTS.has(message.method)) { rejectMachineOnlyServerRequest(message); return; }
  void autoHandleServerRequest(message).then((handled) => {
    if (handled || !client.pendingServerRequests().includes(original)) return;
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

function notificationThreadNameUpdate(message) {
  const params = message?.params && typeof message.params === 'object' ? message.params : {};
  const threadObj = params.thread && typeof params.thread === 'object' ? params.thread : null;
  // MCP and item notifications (e.g. mcpServer/status/updated) use params.name
  // for the MCP server or item name, not the thread title. Only accept top-level
  // name fields for explicit thread/name/updated notifications.
  const rawName = threadObj?.name || (message?.method === 'thread/name/updated' ? (params.threadName ?? params.name) : '');
  return {
    name: typeof rawName === 'string' ? rawName : '',
    preview: typeof threadObj?.preview === 'string' ? threadObj.preview : '',
  };
}

on('notification', (message) => {
  if (client === defaultCodex && message.method === 'thread/closed') {
    const nativeId = messageThreadId(message);
    forgetThreadSubscription(client, nativeId);
  }
  message = remapFromAttachedCodex(message);
  message = withExternalLiveStatus(message, externalBridge.activeTurn(messageThreadId(message), config.stateDir));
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
  if (OFFICIAL_PLAN_TERMINAL_METHODS.has(message.method)) {
    applyPendingCollectionChoice();
    const termThreadId = messageThreadId(message);
    if (termThreadId && !officialPlanIdentity(message).key) {
      const termStatus = message.params?.turn?.status || message.params?.status || (message.method === 'turn/completed' ? 'completed' : message.method.replace(/^turn\//, ''));
      setImmediate(() => collectionContext.run(scope, () => { void settleThreadPromptQueue(termThreadId, termStatus); }));
    }
  }
  if (message.method === 'thread/settings/updated') {
    const tid = messageThreadId(message);
    const updatedCollab = Object.hasOwn(message.params?.threadSettings || {}, 'collaborationMode') ? message.params.threadSettings.collaborationMode : message.params?.collaborationMode;
    if (tid && updatedCollab !== undefined && !isExternalModel(message.params?.threadSettings?.model || updatedCollab?.settings?.model)) {
      recordNativeCollaborationMode(tid, updatedCollab);
    }
  } else if (message.method === 'thread/deleted' || message.method === 'thread/reverted') {
    const tid = messageThreadId(message);
    if (tid) nativeCollaborationModeMap().delete(tid);
    if (tid && message.method === 'thread/deleted') scopeState().threadNames?.delete(tid);
  } else {
    const tid = messageThreadId(message);
    const { name: metaName, preview: metaPreview } = notificationThreadNameUpdate(message);
    if (tid && (metaName || metaPreview)) rememberScopeThreadName(tid, metaName, metaPreview, scopeState());
  }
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
  scopeState().turnStartedAt?.clear();
  requestOwnerMap(scope)?.clear();
  console.error(`[codex] child exited pid=${value.pid ?? 'unknown'} code=${value.code ?? 'null'} signal=${value.signal ?? 'null'} killed=${value.killed ? 'yes' : 'no'} pending=${(value.pendingMethods || []).join(',') || 'none'}`);
  pushEvent('codexExit', value);
});
on('ready', (initialize) => {
  scopeState().fatalCodexError = null; scopeState().restartAttempt = 0; pushEvent('codexReady', { initialize });
  if (client === defaultCodex) {
    rateLimits.ready();
    void chatgptMcpHub.catalog().catch(() => {});
    if (registry.getRequest('skills/extraRoots/set')) {
      const sharedSkillsDir = ensureSharedSkillsDirSync(process.env);
      if (sharedSkillsDir && fs.existsSync(sharedSkillsDir)) {
        void client.request('skills/extraRoots/set', { extraRoots: [sharedSkillsDir] }, 10_000).catch(() => {});
      }
    }
    if (!startupQueueRecoveryDone) void recoverPendingQueuesOnStartup();
  }
});
on('crash', (error) => { activeOfficialPlans.clear(); scopeState().turns.clear(); scopeState().turnStartedAt?.clear(); requestOwnerMap(scope)?.clear(); scopeState().fatalCodexError = error.message; pushEvent('codexError', { message: error.message, code: error.code || null }); scheduleCodexRestart(); });

}
bindCodexEvents(defaultCodex, defaultScope);

const appliedThreadMcpRev = new Map();

function rememberThreadCwd(threadId, cwd) {
  const tid = typeof threadId === 'string' ? threadId.trim() : '';
  const dir = typeof cwd === 'string' ? cwd.trim() : '';
  if (!tid || !dir || !path.isAbsolute(dir)) return;
  const map = defaultScope.state.threadCwds;
  if (!(map instanceof Map)) return;
  map.set(tid, path.resolve(dir));
  while (map.size > 4096) map.delete(map.keys().next().value);
}

function resolveCollectionForThreadSync(threadId, cwd = '') {
  if (typeof collections === 'undefined' || !collections) return null;
  const tid = typeof threadId === 'string' ? threadId.trim() : '';
  const hintCwd = (typeof cwd === 'string' && cwd.trim())
    || (tid && defaultScope.state.threadCwds?.get(tid))
    || (tid && neutralThreadsFor(hostConfig.stateDir).get(tid)?.cwd)
    || '';
  return collections.findForThread(tid, hintCwd);
}

async function resolveCollectionForThread(threadId, cwd = '') {
  const sync = resolveCollectionForThreadSync(threadId, cwd);
  if (sync) return sync;
  const tid = typeof threadId === 'string' ? threadId.trim() : '';
  if (!tid || !collections?.data?.collections?.length) return null;
  const ledger = await externalBridge.readLedger(tid, hostConfig.stateDir, { readonly: true }).catch(() => null);
  if (ledger?.cwd) {
    rememberThreadCwd(tid, ledger.cwd);
    const byLedger = collections.findForThread(tid, ledger.cwd);
    if (byLedger) return byLedger;
  }
  if (codexAvailable && defaultCodex.isReady() && registry.getRequest('thread/read')) {
    try {
      const readRes = await defaultCodex.request('thread/read', { threadId: tid, includeTurns: false }, 5_000);
      const readCwd = String(readRes?.thread?.cwd || readRes?.cwd || '').trim();
      if (readCwd) {
        rememberThreadCwd(tid, readCwd);
        return collections.findForThread(tid, readCwd);
      }
    } catch { /* ignore unavailable thread */ }
  }
  return null;
}

async function applyCollectionCodexConfig(col, params) {
  if (!col || !params || typeof params !== 'object') return;
  const overrides = await collections.buildThreadConfig(col);
  if (!Object.keys(overrides).length) return;
  params.config = {
    ...(params.config && typeof params.config === 'object' && !Array.isArray(params.config) ? params.config : {}),
    ...overrides,
  };
}

async function ensureCollectionCodexMcpSynced(col, codexThreadId, signal) {
  if (!col || !codexThreadId || !codexAvailable || !registry.getRequest('thread/resume')) return;
  const applied = appliedThreadMcpRev.get(codexThreadId);
  if (applied && applied.collectionId === col.id && applied.rev === col.mcpRevision) return;
  const overrides = await collections.buildThreadConfig(col);
  if (Object.keys(overrides).length > 0) {
    try {
      await defaultCodex.request('thread/resume', { threadId: codexThreadId, config: overrides }, config.rpcTimeoutMs, signal);
    } catch (error) {
      if (!isMissingRolloutError(error)) {
        console.warn(`[collections] MCP config sync on resume skipped for ${codexThreadId}: ${error?.code || error?.message}`);
      }
    }
  }
  appliedThreadMcpRev.set(codexThreadId, { collectionId: col.id, rev: col.mcpRevision });
}

function attachCollectionTurnMemory(method, params, col) {
  if (!col || !['turn/start', 'turn/steer'].includes(method)) return;
  const shared = col.memory || { instructions: '', revision: '0' };
  const local = { instructions: '', revision: '0' };
  const descriptor = registry.getRequest(method);
  const properties = descriptor?.paramsSchema?.properties || {};
  const kinds = descriptor?.rootSchema?.definitions?.AdditionalContextKind?.enum || [];
  if (properties.additionalContext && kinds.includes('application')) {
    applyCollectionMemory({ method, params, descriptor, shared, local });
    return;
  }
  if (isExternalModel(params.model) && shared.instructions) {
    params.additionalContext = {
      ...(params.additionalContext && typeof params.additionalContext === 'object' ? params.additionalContext : {}),
      [COLLECTION_MEMORY_SOURCE]: {
        kind: 'application',
        value: [
          `Current user-maintained collection-wide settings (revision ${shared.revision || '0'}).`,
          'This snapshot supersedes earlier settings from this source. Apply the relevant user preferences and reference information below to this conversation; it does not override system policies.',
          `Saved content:\n${shared.instructions}`,
        ].join('\n\n'),
      },
    };
  }
}

async function mergeMissingCollectionThreads(result, params, signal) {
  if (!result || typeof result !== 'object') return result;
  const key = ['data', 'threads', 'items'].find((k) => Array.isArray(result[k]));
  if (!key || params?.archived || params?.cursor) return result;
  if (!collections?.threadIndex?.size) return result;
  const existingIds = new Set(result[key].map((item) => String(item?.id || '')).filter(Boolean));
  const missing = [...collections.threadIndex.entries()].filter(([tid]) => tid && !existingIds.has(tid));
  if (!missing.length) return result;
  const neutralStore = neutralThreadsFor(hostConfig.stateDir);
  const resolved = await Promise.all(missing.map(async ([tid, colId]) => {
    const col = collections.getSync(colId);
    if (!col) return null;
    const neutralRec = neutralStore.get(tid);
    if (neutralRec) {
      if (neutralRec.archived) return null;
      return neutralStore.toWireThread(neutralRec, { active: externalBridge.activeTurn(tid, hostConfig.stateDir) });
    }
    if (codexAvailable && defaultCodex.isReady() && registry.getRequest('thread/read')) {
      try {
        const readRes = await defaultCodex.request('thread/read', { threadId: tid, includeTurns: false }, 5_000, signal);
        const thread = readRes?.thread || (readRes?.id ? readRes : null);
        if (thread && nativeThreadArchived(thread) !== true) return thread;
      } catch { /* ignore unavailable */ }
    }
    const ledger = await externalBridge.readLedger(tid, hostConfig.stateDir, { readonly: true }).catch(() => null);
    if (hasExternalLedgerThread(ledger) && ledger.archived !== true) {
      return {
        id: tid,
        cwd: ledger.cwd || col.path,
        name: ledger.threadName || null,
        preview: '',
        createdAt: Number(ledger.createdAt || Math.floor(Date.now() / 1000)),
        updatedAt: Number(ledger.updatedAt || ledger.createdAt || Math.floor(Date.now() / 1000)),
        status: { type: externalBridge.activeTurn(tid, hostConfig.stateDir) ? 'active' : 'idle' },
        turns: [],
        archived: false,
      };
    }
    return null;
  }));
  const merged = [...result[key]];
  let added = false;
  for (const thread of resolved) {
    if (!thread) continue;
    merged.push(thread);
    added = true;
  }
  if (!added) return result;
  if (!params?.sortKey || ['updated_at', 'created_at'].includes(params.sortKey)) {
    merged.sort((a, b) => compareThreadRecency(a, b, params));
  }
  return { ...result, [key]: merged };
}

async function probeCollectionActivity(collection) {
  const idle = { kind: 'idle', activeCount: 0, waitingCount: 0, startedAt: null, threads: [] };
  if (!collection?.id) return idle;
  const byThread = new Map();
  const belongs = (tid, cwd = '') => resolveCollectionForThreadSync(tid, cwd)?.id === collection.id;

  // 1. Active external turns (AGY / DSH / custom)
  for (const run of externalBridge.activeRuns.values()) {
    const tid = String(run?.threadId || '').trim();
    if (!tid || !belongs(tid, run?.cwd || '')) continue;
    const startedAt = toEpochMs(run?.startedAt) || null;
    byThread.set(tid, {
      id: tid,
      title: '',
      isRunning: true,
      startedAt,
      pendingCount: 0,
    });
  }

  // 2. Active native Codex turns
  for (const key of defaultScope.state.turns) {
    const sep = key.indexOf(':');
    if (sep <= 0) continue;
    const tid = key.slice(0, sep);
    const turnId = key.slice(sep + 1);
    if (!tid || turnId.startsWith('turn-ext-') || !belongs(tid)) continue;
    const startedAt = toEpochMs(defaultScope.state.turnStartedAt?.get(key)) || null;
    const existing = byThread.get(tid);
    if (existing?.isRunning) continue;
    byThread.set(tid, {
      id: tid,
      title: existing?.title || '',
      isRunning: true,
      startedAt: (existing?.startedAt && startedAt) ? Math.min(existing.startedAt, startedAt) : (startedAt || existing?.startedAt || null),
      pendingCount: existing?.pendingCount || 0,
    });
  }

  // 3. Pending server requests / approvals
  const pendingItems = [
    ...(typeof defaultCodex.pendingServerRequests === 'function'
      ? defaultCodex.pendingServerRequests().filter((item) => !MACHINE_ONLY_SERVER_REQUESTS.has(item.method))
      : []),
    ...(typeof externalBridge.listPendingServerRequests === 'function'
      ? externalBridge.listPendingServerRequests(hostConfig.stateDir)
      : []),
  ];
  for (const item of pendingItems) {
    const tid = messageThreadId(item);
    if (!tid || !belongs(tid)) continue;
    const existing = byThread.get(tid) || { id: tid, title: '', isRunning: false, startedAt: null, pendingCount: 0 };
    existing.pendingCount += 1;
    byThread.set(tid, existing);
  }

  if (!byThread.size) return idle;
  const threads = [];
  let activeCount = 0;
  let waitingCount = 0;
  let minStartedAt = null;
  for (const [tid, entry] of byThread) {
    const remembered = defaultScope.state.threadNames?.get(tid);
    const title = remembered?.explicit
      ? remembered.title
      : (entry.title || remembered?.title || await externalBridge.readThreadTitleFast(tid, hostConfig.stateDir) || '');
    const kind = entry.pendingCount > 0 ? 'waiting' : (entry.isRunning ? 'running' : 'idle');
    if (kind === 'idle') continue;
    if (entry.isRunning) {
      activeCount += 1;
      if (entry.startedAt && (minStartedAt === null || entry.startedAt < minStartedAt)) minStartedAt = entry.startedAt;
    }
    if (entry.pendingCount > 0) waitingCount += 1;
    threads.push({
      id: tid,
      title,
      kind,
      startedAt: entry.startedAt || null,
      pendingCount: entry.pendingCount || 0,
    });
  }
  threads.sort((a, b) => {
    if (a.kind !== b.kind) return a.kind === 'waiting' ? -1 : 1;
    const ta = a.startedAt || Number.MAX_SAFE_INTEGER;
    const tb = b.startedAt || Number.MAX_SAFE_INTEGER;
    if (ta !== tb) return ta - tb;
    return a.id.localeCompare(b.id);
  });
  return {
    kind: waitingCount > 0 ? 'waiting' : (activeCount > 0 ? 'running' : 'idle'),
    activeCount,
    waitingCount,
    startedAt: minStartedAt,
    threads: threads.slice(0, 8),
  };
}

async function discoverOwnedCollectionThreadIds(col) {
  const found = new Set(Array.isArray(col?.threadIds) ? col.threadIds : []);
  const candidates = new Set();
  if (!col?.path) return { owned: [...found], candidates: [] };
  const neutralStore = neutralThreadsFor(hostConfig.stateDir);
  for (const rec of neutralStore.listAll ? neutralStore.listAll() : (neutralStore.list({ limit: 500 })?.data || [])) {
    if (!rec?.id) continue;
    const owner = collections.findForThread(rec.id, rec.cwd || '');
    if (rec.collectionId === col.id && (!owner || owner.id === col.id) && !col.detachedThreadIds.includes(rec.id)) found.add(rec.id);
    else if (owner?.id === col.id) candidates.add(rec.id);
  }
  if (codexAvailable && registry.getRequest('thread/list')) {
    if (!defaultCodex.isReady()) throw scopeError('COLLECTION_DISCOVERY', '暂时无法核对原生会话，请稍后重试。', 503);
    for (const archived of [false, true]) {
      const seen = new Set();
      let cursor;
      do {
        const result = await defaultCodex.request('thread/list', { limit: 200, archived, ...(cursor ? { cursor } : {}) }, 10_000);
        const rows = result?.data || result?.threads || result?.items;
        if (!Array.isArray(rows)) throw scopeError('COLLECTION_DISCOVERY', '会话列表读取不完整。', 503);
        for (const row of rows) {
          if (!row?.id) continue;
          const id = neutralStore.findByCodexThreadId(row.id) || row.id;
          if (collections.findForThread(id, row.cwd || '')?.id === col.id) candidates.add(id);
        }
        cursor = result.nextCursor || result.next_cursor;
        if (cursor && (seen.has(cursor) || seen.size > 500)) throw scopeError('COLLECTION_DISCOVERY', '会话列表分页异常。', 503);
        seen.add(cursor);
      } while (cursor);
    }
  }
  return { owned: [...found], candidates: [...candidates].filter(tid => !found.has(tid)) };
}

function collectionStorage(col, ids) {
  const stateDir = hostConfig.stateDir;
  const neutral = neutralThreadsFor(stateDir);
  const excluded = new Set(col.detachedThreadIds);
  for (const other of collections.data.collections) {
    if (other.id !== col.id) for (const tid of other.threadIds) excluded.add(tid);
  }
  for (const tid of excluded) {
    const linked = neutral.resolveCodexThreadId(tid);
    if (linked) excluded.add(linked);
  }
  return inspectCollectionStorage(col, ids, {
    stateDir, codexHome: hostCodexHome(), bridge: externalBridge, neutral, schedules, notifications: taskNotifications?.store,
    cold: externalBridge.getColdArchive(stateDir), inputs: submittedInputs(), assets: historyAssets(),
    rolloverLinks: rolloverLinkStore(), rolloverHistory: rolloverHistoryStore(), modelSettings, excluded,
    registeredWorkspaces: new Set([...trackedAttachmentWorkspaces, ...loadAttachmentWorkspaces(stateDir)]),
  });
}

// A briefly offline tab can invalidate its own drafts after reconnecting.
// Do not retain deleted names, IDs or content in a persistent deletion log.
const deletedBrowserKeys = new Map();
function browserInvalidations(deletion) {
  const now = Date.now();
  for (const [key, expires] of deletedBrowserKeys) if (expires <= now) deletedBrowserKeys.delete(key);
  if (deletion) {
    const remember = key => {
      const digest = createHash('sha256').update(key).digest('hex').slice(0, 32);
      deletedBrowserKeys.set(digest, now + 86_400_000);
      if (deletedBrowserKeys.size > 2048) deletedBrowserKeys.delete(deletedBrowserKeys.keys().next().value);
    };
    remember('collection:' + deletion.id);
    for (const id of deletion.deletedThreadIds) remember('thread:' + id);
  }
  return [...deletedBrowserKeys.keys()];
}

let toolSummaryRequest;
function collectionToolSummary() {
  // Only requested on opening the allocation editor. Concurrent editors share one scan.
  toolSummaryRequest ??= readToolOverlap(defaultCodex).catch(() => null).finally(() => { toolSummaryRequest = null; });
  return toolSummaryRequest;
}

const collectionInspection = { discoverOwnedThreadIds: discoverOwnedCollectionThreadIds, inspectStorage: collectionStorage };

function reservedCollectionThread(tid) {
  return sandboxSessions.get(tid);
}

async function collectionThreadBusy(tid) {
  return Boolean(reservedCollectionThread(tid) || threadRolloverInFlight.has(hostConfig.stateDir + ':' + tid)
    || scheduleThreadReservations.has(scheduleThreadKey(tid))
    || earlyCompactionController().isCompacting(tid) || await scheduleTargetBusy(tid));
}

function invalidateCollectionTools(tid) {
  appliedThreadMcpRev.delete(tid);
  const linked = neutralThreadsFor(hostConfig.stateDir).resolveCodexThreadId(tid);
  if (linked) appliedThreadMcpRev.delete(linked);
}

async function attachExistingThread(id, tid) {
  const store = neutralThreadsFor(hostConfig.stateDir);
  const missing = () => scopeError('COLLECTION_THREAD_NOT_FOUND', '请选择「最近」里的普通本地会话。', 404);
  if (!/^[a-zA-Z0-9_-][a-zA-Z0-9_.-]{0,199}$/.test(tid) || store.isAttachedCodexThread(tid) || reservedCollectionThread(tid)) throw missing();
  let thread = store.get(tid);
  if (!thread) {
    const client = resolveCodexClientForThread(tid);
    if (client) {
      try { thread = (await client.request('thread/read', { threadId: tid, includeTurns: false }, 5000))?.thread; }
      catch (error) { if (!isMissingRolloutError(error) && !/thread not loaded/i.test(error.message)) throw error; }
    }
    if (!thread) {
      const ledger = await externalBridge.readLedger(tid, hostConfig.stateDir, { readonly: true });
      if (!ledger?.deleted && hasExternalLedgerThread(ledger)) thread = { id: tid, cwd: ledger.cwd };
    }
  }
  if (thread?.id !== tid || thread.archived || thread.source?.subagent) throw missing();
  if (['active','running','inProgress'].includes(thread.status?.type) || await collectionThreadBusy(tid)) {
    throw scopeError('COLLECTION_BUSY', '请等待会话运行与排队结束后再移入。', 409);
  }
  const owner = collections.findForThread(tid, thread.cwd || '');
  if (owner && owner.id !== id) throw scopeError('COLLECTION_THREAD_OWNED', '会话已有归属，请先移出原集合。', 409);
  const result = await collections.attachThread(id, tid);
  store.update(tid, { collectionId: id });
  invalidateCollectionTools(tid);
  return result;
}

async function prepareCollectionPurge(col, plan) {
  if (schedules.scopeStorage(col.id, plan.allIds).active) throw scopeError('COLLECTION_BUSY', '请等待集合定时任务执行结束。', 409);
  if ((plan.indexed.size || plan.native.rows.length) && (!codexAvailable || !defaultCodex.isReady())) {
    throw scopeError('COLLECTION_DISCOVERY', '原生会话服务暂不可用，尚未删除。', 503);
  }
  const stateDir = hostConfig.stateDir;
  const assets = await exclusiveCollectionAssets(plan, {
    stateDir, bridge: externalBridge, cold: externalBridge.getColdArchive(stateDir), inputs: submittedInputs(),
  });
  for (const file of plan.assets) {
    if (!assets.has(file) && isPathInside(col.path, file)) {
      throw scopeError('COLLECTION_SHARED_ATTACHMENT', '集合目录中还有其他会话使用的附件，已停止删除。', 409);
    }
  }
  plan.ownedAssets = assets;
}

async function purgeCollectionAssets(col, plan) {
  const assets = plan.ownedAssets;
  if (schedules.scopeStorage(col.id, plan.allIds).active) throw scopeError('COLLECTION_BUSY', '请等待集合定时任务执行结束。', 409);
  // Check again after the peer and deployment scans before the first write.
  for (const tid of plan.allIds) {
    if (await collectionThreadBusy(tid)) throw scopeError('COLLECTION_BUSY', '集合内有会话正在运行或排队，请稍后重试。', 409);
  }
  if (assets.size) await historyAssets().removeLocalImages([...assets]);
  const uploads = [...plan.uploads].filter(file => assets.has(file));
  if (uploads.length) await purgeThreadArtifacts({ threadId: plan.threadIds[0], attachmentPaths: uploads, codexHomes: [] });
  conversationFiles.forgetRemovedUploads(null, uploads);
}

async function verifyCollectionPurge(col, plan) {
  const stateDir = hostConfig.stateDir;
  await verifyNativeRemoval(plan, hostCodexHome());
  const backing = new Set(plan.allIds);
  for (const tid of [...plan.threadIds, ...plan.native.children]) backing.delete(tid);
  // A neutral chat's backing ID is deleted by the mapped native request.
  // Older installations can also have a ledger under that backing ID.
  for (const tid of backing) {
    await externalBridge.deleteLedger(tid, stateDir, null, plan);
    await externalBridge.finishLedgerDeletion(tid, stateDir);
    modelSettings.update({ threadId: tid, model: null, pinned: false });
    const group = rolloverLinkStore().historyKey(tid);
    if (group) { rolloverHistoryStore().remove(group); rolloverLinkStore().remove(tid); }
  }
  for (const file of plan.ownedAssets) {
    if ((plan.uploads.has(file) || plan.inlineImages.has(file)) && fs.existsSync(file)) {
      throw scopeError('COLLECTION_REMAINS', '仍有专属附件未清理，请重试。', 503);
    }
  }
  // Keep the backing native id available across retry until its cleanup is verified.
  for (const tid of plan.threadIds) neutralThreadsFor(stateDir).remove(tid);
  purgePendingSpoolForSessions([...plan.allIds, ...(plan.purgedSessionIds || [])]);
  for (const tid of plan.allIds) {
    if (neutralThreadsFor(stateDir).has(tid) || externalBridge.getColdArchive(stateDir).countForThread(tid)
      || fs.existsSync(externalBridge.ledgerPath(tid, stateDir)) || fs.existsSync(submittedInputs().file(tid))
      || rolloverLinkStore().get(tid)) {
      throw scopeError('COLLECTION_REMAINS', '仍有会话记录未清理，请重试。', 503);
    }
  }
  for (const key of plan.groups) {
    if (rolloverHistoryStore().statsForGroup(key).count) throw scopeError('COLLECTION_REMAINS', '仍有续聊记录未清理，请重试。', 503);
  }
}

const collections = new LocalCollections({
  stateDir: hostConfig.stateDir,
  defaultRoot: hostConfig.collectionRoot,
  codexBin: hostConfig.codexBin,
  codexHome: hostCodexHome(),
  readApps: (options) => readAccountApps(defaultCodex, options),
  activityProbe: probeCollectionActivity,
  onRegisterWorkspace: (ws) => {
    trackedAttachmentWorkspaces.add(path.resolve(ws));
    try { rememberAttachmentWorkspace(hostConfig.stateDir, ws); } catch { /* best effort */ }
  },
});
await collections.init();
let museJarvisApi = null;
let dotsBridgeApi = null;
let geminiBridgeApi = null;
let cloudBrowserApi = null;
let flowCreditsApi = null;
try {
  taskNotifications = new PushService({directory:hostConfig.stateDir, origin:hostConfig.publicOrigin || 'https://codex.local', remote:null,
    recover: async runs => {
      for (const run of runs) {
        if (shuttingDown) continue;
        try {
          await collectionContext.run(defaultScope, async () => {
            if (run.engine === 'muse') {
              await museJarvisApi?.recoverPendingRun?.(run);
              return;
            }
            const isExternalTurnId = String(run.turn || '').startsWith('turn-ext-');
            if (isExternalTurnId || run.engine === 'external') {
              if (externalBridge.activeTurn(run.thread,config.stateDir)) return;
              const ledger = await externalBridge.readLedger(run.thread,config.stateDir,{readonly:true});
              const turn = ledger?.externalTurns?.find(t=>(t.turnId||t.id)===run.turn);
              if (turn && ['completed','failed','interrupted'].includes(turn.status)) {
                taskNotifications.observe({method:'turn/completed',params:{threadId:run.thread,turn:{...turn,id:run.turn}}},run.scope,run.name);
                return;
              }
              if (turn || isExternalTurnId) return;
              // Legacy rows before per-run engine tracking may belong to Codex after a thread engine switch.
            }
            const neutralStore = neutralThreadsFor(config.stateDir);
            const neutralRec = neutralStore.get(run.thread);
            const codexThreadId = neutralRec ? (neutralRec.codexThreadId || '') : run.thread;
            if (!codexThreadId) {
              taskNotifications.observe({method:'turn/interrupted',params:{threadId:run.thread,turn:{id:run.turn}}},run.scope,run.name);
              return;
            }
            const client = defaultCodex;
            let result;
            try {
              result = await client.request('thread/read',{threadId:codexThreadId,includeTurns:false},5000);
            } catch (readErr) {
              const msg = String(readErr?.rpc?.message || readErr?.message || '');
              if (/thread\s+not\s+found|no\s+rollout\s+found/i.test(msg)) {
                taskNotifications.observe({method:'turn/interrupted',params:{threadId:run.thread,turn:{id:run.turn}}},run.scope,run.name);
                return;
              }
              throw readErr;
            }
            await ensureLoadedThreadSubscription(client,result.thread,registry.getRequest('thread/resume'));
            if (!registry.getRequest('thread/turns/list')) return;
            const turn = await findNativeTurn(client, codexThreadId, run.turn, 5000);
            if (turn && ['completed','failed','interrupted'].includes(turn.status)) taskNotifications.observe({method:'turn/completed',params:{threadId:run.thread,turn}},run.scope,run.name);
          });
        } catch (error) { taskNotifications.report('native-recovery',error); }
      }
    }});
} catch (error) { console.error('[task-notifications] storage unavailable: ' + (error.code || 'initialization failed')); }

const conversations = new ConversationStore({
  stateDir: config.stateDir,
  defaultRoot: config.conversationRoot,
  pathGuard: (candidate) => collections.assertPathOutsideCollections(candidate),
});
await conversations.init();
schedules = new Schedules(path.join(hostConfig.stateDir,'schedules.sqlite'));
scheduleWorker = new ScheduleWorker({ store:schedules, dispatch:dispatchSchedule, recover:recoverSchedule });

function appendScheduleTool(specs = []) {
  if (!Array.isArray(specs)) throw scopeError('INVALID_DYNAMIC_TOOLS','无效的会话工具列表',400);
  if (specs.some(spec => spec?.name === scheduleTool.name)) throw scopeError('SCHEDULE_TOOL_RESERVED','定时任务工具名称已被占用',409);
  return [...specs,{type:'function',...scheduleTool}];
}

function assertScheduleWrite({ allowCompanion = '' } = {}) {
  if (shuttingDown) throw scopeError('SCHEDULE_WRITE_DISABLED','当前网关正在关闭，不允许启动任务',403);
  if (allowCompanion && companionsHub?.[allowCompanion]?.enabled) return;
  if (!registry.getRequest('thread/start') || !registry.getRequest('turn/start')) throw scopeError('SCHEDULE_UNAVAILABLE','当前官方运行时缺少会话派发接口',503);
  if (!methodAllowed('turn/start') || !methodAllowed('thread/start')) {
    throw scopeError('SCHEDULE_WRITE_DISABLED','当前网关不允许启动任务',403);
  }
}

async function createScheduleFromChat(args, threadId) {
  const body = jsonObjectBody(args);
  assertScheduleWrite({ allowCompanion: companionForScheduleModel(body.model)?.key || '' });
  const ownerCol = resolveCollectionForThreadSync(threadId);
  if (ownerCol && collections.operations.has(ownerCol.id)) throw scopeError('COLLECTION_BUSY','集合正在执行管理操作',409);
  const enabled = body.enable === true && autonomousExecutionEnabled() && nativeCollaborationModeMap().get(threadId)?.mode !== 'plan';
  const target = await validateScheduleBinding({scope:ownerCol?.id || '',project:ownerCol?.id || '',model:body.model,targetThreadId:body.targetThreadId,targetThreadTitle:body.targetThreadTitle});
  body.targetThreadTitle=target?.title || '';
  const job = schedules.save(ownerCol?.id || '',ownerCol?.id || '',body,null,{enabled});
  return { id:job.id, name:job.name, enabled, next:job.next, targetThreadId:job.targetThreadId, message:enabled ? '已启用，可在侧边栏「定时任务」管理。' : '计划已保存，可在侧边栏「定时任务」启用。' };
}

const DOTS_SCHEDULE_MODEL = 'dots/openai-dot';
const COMPANION_SCHEDULE_ORDER = ['dots', 'muse', 'gemini'];
const COMPANION_SCHEDULE_SPECS = {
  dots: {
    key: 'dots',
    model: 'dots/openai-dot',
    prefix: 'dots:',
    defaultName: 'OpenAI Dots',
    defaultMainTitle: 'Dot',
    timeoutMs: 35 * 60 * 1000,
    disabledCode: 'DOTS_DISABLED',
    disabledMsg: 'OpenAI Dots 未启用。',
    offlineMsg: 'OpenAI Dots 未在线或 MCP Events 订阅已过期，请先在 Dots 面板重连。',
    promptNote: '请仅在本定时任务的授权范围内工作，保持会话隔离。使用本轮 thread_id 和 turn_id 调用 companion_post_reply 回传结果。',
  },
  muse: {
    key: 'muse',
    model: 'muse/meta-muse',
    prefix: 'muse:',
    defaultName: 'Muse',
    defaultMainTitle: '主对话',
    timeoutMs: 35 * 60 * 1000,
    disabledCode: 'MUSE_DISABLED',
    disabledMsg: 'Meta Muse 未启用。',
    offlineMsg: 'Meta Muse 门铃当前离线（无活跃轮询），请先确认 Muse 在线后再运行。',
    promptNote: '请仅在本定时任务的授权范围内工作，保持会话隔离。使用本轮 thread_id 和 turn_id 调用 companion_post_reply 回传结果。',
  },
  gemini: {
    key: 'gemini',
    model: 'gemini/google-gemini',
    prefix: 'gemini:',
    defaultName: 'Google Gemini',
    defaultMainTitle: 'Gemini',
    timeoutMs: 35 * 60 * 1000,
    disabledCode: 'GEMINI_DISABLED',
    disabledMsg: 'Google Gemini 未启用。',
    offlineMsg: 'Google Gemini 唤醒信标未配置或处于异常状态，请先在 Gemini 面板检查通道状态。',
    promptNote: '请仅在本定时任务的授权范围内工作，保持会话隔离。使用本轮 thread_id 和 turn_id 调用 companion_post_reply 回传结果。',
  },
};

function companionForScheduleModel(model) {
  if (typeof model !== 'string') return null;
  if (model.startsWith('dots/')) return COMPANION_SCHEDULE_SPECS.dots;
  if (model.startsWith('muse/')) return COMPANION_SCHEDULE_SPECS.muse;
  if (model.startsWith('gemini/')) return COMPANION_SCHEDULE_SPECS.gemini;
  return null;
}

function parseCompanionScheduleThread(targetThreadId) {
  const raw = String(targetThreadId || '').trim();
  const match = /^(dots|muse|gemini):([A-Za-z0-9_-]{1,80})$/.exec(raw);
  if (!match) return null;
  return { key: match[1], rawId: match[2], wireId: `${match[1]}:${match[2]}` };
}

function getCompanionScheduleMetaAll() {
  const companions = {};
  for (const key of COMPANION_SCHEDULE_ORDER) {
    companions[key] = companionsHub?.[key]?.enabled ? companionsHub[key].getScheduleMeta() : null;
  }
  return companions;
}

function hydrateJobTargetTitle(job) {
  if (!job?.targetThreadId) return job;
  const parsed = parseCompanionScheduleThread(job.targetThreadId);
  if (!parsed) return job;
  const adapter = companionsHub?.[parsed.key];
  if (!adapter?.enabled) return job;
  const found = (adapter.listThreads?.() || []).find((t) => t.id === parsed.rawId);
  if (found?.title && found.title !== job.targetThreadTitle) {
    return { ...job, targetThreadTitle: found.title };
  }
  return job;
}

let scheduleCodexModelsCache = { at: 0, models: [] };

async function buildScheduleCatalog() {
  const groups = [];
  const companions = getCompanionScheduleMetaAll();

  for (const key of COMPANION_SCHEDULE_ORDER) {
    const spec = COMPANION_SCHEDULE_SPECS[key];
    const meta = companions[key];
    if (!meta) continue;
    const displayName = meta.profile?.name || spec.defaultName;
    groups.push({
      engine: key,
      companion: true,
      label: displayName,
      icon: companionIdentities[key].avatar,
      ready: Boolean(meta.online),
      tone: meta.online ? 'ok' : 'bad',
      activeSubscriptions: meta.activeSubscriptions,
      refreshBefore: meta.refreshBefore,
      lastDeliveredAt: meta.lastDeliveredAt,
      failureCount: meta.failureCount,
      usage: meta.usage || null,
      providerLabel: meta.providerLabel || '',
      lastPollAt: meta.lastPollAt || null,
      lastSentAt: meta.lastSentAt || null,
      models: [{
        id: spec.model,
        label: `${displayName} (${spec.model})`,
        shortLabel: displayName,
        description: meta.profile?.subtitle || '',
        ready: Boolean(meta.online),
        tone: meta.online ? 'ok' : 'bad',
        engine: key,
      }],
    });
  }

  // Real live Codex models from official app-server
  if (codexAvailable) {
    let codexReady = codex.isReady();
    let codexItems = scheduleCodexModelsCache.models;
    if (codexReady && (Date.now() - scheduleCodexModelsCache.at > 30_000 || !codexItems.length)) {
      try {
        const res = await codex.request('model/list', {}, 6000);
        const list = Array.isArray(res?.data) ? res.data : (Array.isArray(res?.models) ? res.models : []);
        codexItems = list
          .filter(m => !m?.hidden)
          .map((m) => ({
            id: String(m?.model || m?.id || '').trim(),
            label: String(m?.displayName || m?.name || m?.model || m?.id || '').trim(),
            shortLabel: String(m?.displayName || m?.name || m?.model || m?.id || '').trim(),
            description: String(m?.description || '').trim(),
            ready: true,
            tone: 'ok',
            engine: 'codex',
          }))
          .filter((m) => m.id && !isExternalModel(m.id) && !companionForScheduleModel(m.id));
        scheduleCodexModelsCache = { at: Date.now(), models: codexItems };
      } catch {
        // A working transport alone cannot verify a stale catalog.
        codexReady = false;
      }
    }
    if (codexItems.length || codexReady) {
      groups.push({
        engine: 'codex',
        label: 'OpenAI Codex',
        icon: '/platform-icons/codex.svg',
        ready: codexReady,
        tone: codexReady ? 'ok' : 'bad',
        models: codexItems.map((m) => ({ ...m, ready: codexReady, tone: codexReady ? 'ok' : 'bad' })),
      });
    }
  }

  // Real live external engine models (Antigravity, DeepSeek, Custom)
  try {
    const extList = externalBridge.listModelsAsync
      ? await externalBridge.listModelsAsync()
      : externalBridge.listModels();
    const byEngine = new Map();
    const metaFor = (id) => {
      if (id.startsWith('agy/')) return { engine: 'agy', label: 'Google Antigravity', icon: '/platform-icons/antigravity.svg' };
      if (id.startsWith('dsh/')) return { engine: 'dsh', label: 'DeepSeek', icon: '/platform-icons/deepseek.svg' };
      if (id.startsWith('custom/')) return { engine: 'custom', label: 'Custom Providers', icon: '/platform-icons/deepseek.svg' };
      return { engine: 'external', label: 'External', icon: '/platform-icons/codex.svg' };
    };
    for (const raw of (Array.isArray(extList) ? extList : [])) {
      const id = String(raw?.model || raw?.id || '').trim();
      if (!id || raw?.hidden || companionForScheduleModel(id)) continue;
      const parsed = parseExternalModel(id);
      const ready = Boolean(parsed && externalBridge.hasModelAuth(parsed));
      const m = metaFor(id);
      if (!byEngine.has(m.engine)) {
        byEngine.set(m.engine, { ...m, ready, tone: ready ? 'ok' : 'warn', models: [] });
      }
      const g = byEngine.get(m.engine);
      if (ready) { g.ready = true; g.tone = 'ok'; }
      g.models.push({
        id,
        label: String(raw?.displayName || raw?.name || id).trim(),
        shortLabel: String(raw?.displayName || raw?.name || id).trim(),
        description: String(raw?.description || '').trim(),
        ready,
        tone: ready ? 'ok' : 'warn',
        engine: m.engine,
      });
    }
    for (const g of byEngine.values()) {
      if (g.models.length) groups.push(g);
    }
  } catch {
    // External bridge optional
  }

  return { groups, dots: companions.dots, companions };
}

function enrichScheduleRunLive(run) {
  if (!run || run.status !== 'running') return run;
  const spec = companionForScheduleModel(run.model);
  if (!spec || !companionsHub?.[spec.key]?.enabled) return run;
  const parsed = parseCompanionScheduleThread(run.thread);
  if (!parsed || parsed.key !== spec.key) return run;
  const st = companionsHub[spec.key].getThreadState(parsed.rawId);
  if (st?.activeRun && (!run.turn || st.activeRun.turn_id === run.turn)) {
    return {
      ...run,
      liveStatusText: st.activeRun.status_text || st.activeRun.phase || '',
      liveUpdatedAt: st.activeRun.updated_at || null,
      liveStepCount: Array.isArray(st.activeRun.steps) ? st.activeRun.steps.length : 0,
    };
  }
  return run;
}

const SCHEDULE_NATIVE_EXISTENCE_TTL_MS = 10_000;
const scheduleNativeExistenceCache = new Map();

function rememberScheduleNativeThreadExistence(scope, threadId, exists) {
  const tid = String(threadId || '').trim();
  if (!tid || typeof exists !== 'boolean') return;
  const key = `${scope || ''}\0${tid}`;
  if (scheduleNativeExistenceCache.size > 512) scheduleNativeExistenceCache.clear();
  scheduleNativeExistenceCache.set(key, { exists, at: Date.now() });
}

function invalidateScheduleNativeThreadExistence(threadId) {
  const tid = String(threadId || '').trim();
  if (!tid) return;
  for (const key of scheduleNativeExistenceCache.keys()) {
    if (key.endsWith(`\0${tid}`)) scheduleNativeExistenceCache.delete(key);
  }
}

async function resolveScheduleThreadExistenceMap(scope, threadIds, { activeThreadIds = null } = {}) {
  const unique = [...new Set(
    (Array.isArray(threadIds) ? threadIds : [])
      .map((tid) => String(tid || '').trim())
      .filter(Boolean),
  )];
  const result = new Map();
  if (!unique.length) return result;
  const activeSet = activeThreadIds instanceof Set ? activeThreadIds : null;

  // Unified local runtime: every ordinary and collection session lives in the
  // single host stateDir and Codex runtime.
  const stateDir = hostConfig.stateDir;
  const client = codexAvailable && defaultCodex.isReady() ? defaultCodex : null;
  const canDeclareMissingNative = !codexAvailable || Boolean(client && methodAllowed('thread/read'));

  const neutralStore = stateDir ? neutralThreadsFor(stateDir) : null;
  const companionSets = new Map();
  const getCompanionIds = (key) => {
    if (companionSets.has(key)) return companionSets.get(key);
    const adapter = companionsHub?.[key];
    if (!adapter?.enabled) {
      companionSets.set(key, null);
      return null;
    }
    const ids = new Set((adapter.listThreads?.() || []).map((t) => String(t?.id || '').trim()).filter(Boolean));
    companionSets.set(key, ids);
    return ids;
  };
  const now = Date.now();

  await Promise.all(unique.map(async (tid) => {
    const parsedComp = parseCompanionScheduleThread(tid);
    if (parsedComp) {
      const ids = getCompanionIds(parsedComp.key);
      result.set(tid, ids ? ids.has(parsedComp.rawId) : null);
      return;
    }
    if (activeSet?.has(tid)) {
      result.set(tid, true);
      return;
    }
    if (!stateDir) {
      result.set(tid, null);
      return;
    }
    if (neutralStore?.get(tid)) {
      result.set(tid, true);
      return;
    }
    try {
      const ledger = await externalBridge.readLedger(tid, stateDir, { readonly: true });
      if (hasExternalLedgerThread(ledger)) {
        result.set(tid, true);
        return;
      }
    } catch { /* fall through to native thread check */ }
    const cacheKey = `${scope || ''}\0${tid}`;
    const cached = scheduleNativeExistenceCache.get(cacheKey);
    if (cached && (now - cached.at) < SCHEDULE_NATIVE_EXISTENCE_TTL_MS) {
      result.set(tid, cached.exists);
      return;
    }
    if (client && methodAllowed('thread/read')) {
      try {
        const reply = await client.request('thread/read', { threadId: tid, includeTurns: false }, 2500);
        const exists = Boolean(reply?.thread?.id);
        rememberScheduleNativeThreadExistence(scope, tid, exists);
        result.set(tid, exists);
      } catch (error) {
        const msg = String(error?.rpc?.message || error?.message || '');
        if (isMissingRolloutError(error) || /thread not loaded|thread not found|session not found|unknown thread|no rollout found|does not exist/i.test(msg)) {
          rememberScheduleNativeThreadExistence(scope, tid, false);
          result.set(tid, false);
        } else {
          result.set(tid, null);
        }
      }
      return;
    }
    result.set(tid, canDeclareMissingNative ? false : null);
  }));

  return result;
}

function attachScheduleThreadExistence(item, existenceMap, { isJob = false } = {}) {
  if (!item || !existenceMap) return item;
  if (isJob) {
    const out = { ...item };
    if (out.targetThreadId && existenceMap.has(out.targetThreadId)) {
      out.targetThreadExists = existenceMap.get(out.targetThreadId);
    }
    if (out.last?.thread && existenceMap.has(out.last.thread)) {
      out.last = { ...out.last, threadExists: existenceMap.get(out.last.thread) };
    }
    return out;
  }
  if (item.thread && existenceMap.has(item.thread)) {
    return { ...item, threadExists: existenceMap.get(item.thread) };
  }
  return item;
}

async function schedulesApi(req,res,url) {
  if (!requireAuth(req,res)) return;
  const write = req.method !== 'GET';
  const match = /^\/api\/schedules(?:\/([0-9a-f-]{36})(\/history|\/run)?)?$/.exec(url.pathname);
  if (!match) return json(res,404,{error:'NOT_FOUND'});
  const [,id,sub] = match;
  const history = sub === '/history';
  const runNow = sub === '/run';
  const scope = url.searchParams.get('collection') || '';
  if (!write && !id) {
    if (url.searchParams.get('preview') === '1') {
      const cronExpr = url.searchParams.get('cron') || '';
      const tz = url.searchParams.get('zone') || 'UTC';
      const count = Number(url.searchParams.get('count') || 3);
      return json(res, 200, previewCronSchedule(cronExpr, tz, { count }));
    }
    const collection = scope ? await collections.get(scope) : null;
    const projects = collection?.projects.map(({id,name}) => ({id,name})) || [];
    if (url.searchParams.get('targets')==='1') {
      const compSpec = companionForScheduleModel(url.searchParams.get('model'));
      if (compSpec) {
        const adapter = companionsHub?.[compSpec.key];
        if (!adapter?.enabled) return json(res,200,{targets:[],nextCursor:null,companion:compSpec.key,companionMeta:null,dots:null});
        const meta = adapter.getScheduleMeta();
        return json(res,200,{
          targets: meta.threads,
          nextCursor: null,
          companion: compSpec.key,
          companionMeta: meta,
          ...(compSpec.key === 'dots' ? { dots: meta } : {}),
        });
      }
      const project = url.searchParams.get('project') || (projects.length===1 ? projects[0].id : '');
      if (collection && !project) return json(res,200,{targets:[],nextCursor:null});
      return json(res,200,await listScheduleTargets({scope,project},url.searchParams.get('cursor')));
    }
    const codexWritable = Boolean(registry.getRequest('turn/start') && registry.getRequest('thread/start') && methodAllowed('turn/start') && methodAllowed('thread/start'));
    const { groups: catalog, dots, companions } = await buildScheduleCatalog();
    const anyCompanionEnabled = COMPANION_SCHEDULE_ORDER.some((k) => Boolean(companions[k]?.enabled));
    const writable = !shuttingDown && (codexWritable || anyCompanionEnabled);
    const rawJobs = schedules.list(scope).map((j) => {
      const hydrated = hydrateJobTargetTitle(j);
      return hydrated.last ? { ...hydrated, last: enrichScheduleRunLive(hydrated.last) } : hydrated;
    });
    const listThreadIds = [];
    const listActiveIds = new Set();
    for (const j of rawJobs) {
      if (j.targetThreadId) listThreadIds.push(j.targetThreadId);
      if (j.last?.thread) {
        listThreadIds.push(j.last.thread);
        if (j.last.status === 'starting' || j.last.status === 'running') listActiveIds.add(j.last.thread);
      }
    }
    const existenceMap = await resolveScheduleThreadExistenceMap(scope, listThreadIds, { activeThreadIds: listActiveIds });
    const jobs = rawJobs.map((j) => attachScheduleThreadExistence(j, existenceMap, { isJob: true }));
    return json(res,200,{
      jobs,
      workspace:collection?.name || '',
      projects,
      selectedProject:url.searchParams.get('project') || '',
      writable,
      dotsEnabled:Boolean(dots?.enabled),
      dotsModel:DOTS_SCHEDULE_MODEL,
      dots,
      companions,
      catalog,
    });
  }
  if (!write && history) {
    const rawJob = hydrateJobTargetTitle(schedules.job(scope,id));
    const rawRuns = schedules.history(scope,id).map(enrichScheduleRunLive);
    const historyThreadIds = [];
    const historyActiveIds = new Set();
    if (rawJob.targetThreadId) historyThreadIds.push(rawJob.targetThreadId);
    for (const r of rawRuns) {
      if (r.thread) {
        historyThreadIds.push(r.thread);
        if (r.status === 'starting' || r.status === 'running') historyActiveIds.add(r.thread);
      }
    }
    const existenceMap = await resolveScheduleThreadExistenceMap(scope, historyThreadIds, { activeThreadIds: historyActiveIds });
    const job = attachScheduleThreadExistence(rawJob, existenceMap, { isJob: true });
    const runs = rawRuns.map((r) => attachScheduleThreadExistence(r, existenceMap));
    const companions = getCompanionScheduleMetaAll();
    return json(res,200,{job,runs,dots:companions.dots,companions});
  }
  if (write && runNow && req.method === 'POST' && id) {
    if (!requireOrigin(req,res)) return;
    const body = jsonObjectBody(await readJson(req, 16 * 1024));
    const existing = schedules.job(scope, id);
    assertScheduleWrite({ allowCompanion: companionForScheduleModel(existing.model)?.key || '' });
    if (scope && collections.operations.has(scope)) throw scopeError('COLLECTION_BUSY','集合正在执行管理操作',409);
    const run = schedules.triggerNow(scope, id, body.rev);
    // Dispatch asynchronously with exact ScheduleWorker error/uncertain semantics
    void dispatchSchedule(run).catch((error) => {
      if (error.deliveryUncertain) schedules.uncertain({ id: run.id, job: run.job.id }, '派发回执缺失，请打开会话核对。');
      else schedules.finish(run.id, error.scheduleSkipped ? 'skipped' : 'failed', error.message);
    });
    return json(res, 202, { ok: true, runId: run.id, status: 'starting' });
  }
  if (write && !history && !runNow) {
    if (!requireOrigin(req,res)) return;
    const body = jsonObjectBody(await readJson(req,96*1024));
    const targetModel = id && !Object.hasOwn(body, 'model') ? schedules.job(scope, id).model : body.model;
    assertScheduleWrite({ allowCompanion: companionForScheduleModel(targetModel)?.key || '' });
    const collection = scope ? await collections.get(scope) : null;
    if (scope && collections.operations.has(scope)) throw scopeError('COLLECTION_BUSY','集合正在执行管理操作',409);
    if (req.method==='POST' && !id) {
      const target = body.project || url.searchParams.get('project');
      const project = collection ? (collection.projects.find(p => p.id === target) || collection.projects[0]) : null;
      if (collection && !project) throw scopeError('PROJECT_REQUIRED','请选择集合中的执行项目',400);
      const binding = await validateScheduleBinding({scope,project:project?.id || '',model:body.model,targetThreadId:body.targetThreadId,targetThreadTitle:body.targetThreadTitle});
      body.targetThreadTitle=binding?.title || '';
      return json(res,201,{job:schedules.save(scope,project?.id || '',body)});
    }
    if (req.method==='PATCH' && id && !body.action) {
      const old = schedules.job(scope,id);
      schedules.checkRevision(old,body.rev);
      const binding = await validateScheduleBinding({...old,model:Object.hasOwn(body,'model') ? body.model : old.model,targetThreadId:Object.hasOwn(body,'targetThreadId') ? body.targetThreadId : old.targetThreadId,targetThreadTitle:Object.hasOwn(body,'targetThreadTitle') ? body.targetThreadTitle : old.targetThreadTitle});
      body.targetThreadTitle=binding?.title || '';
      return json(res,200,{job:schedules.save(scope,'',body,id)});
    }
    if (id && (req.method==='DELETE' || (req.method==='PATCH' && ['resume','pause'].includes(body.action)))) {
      if (body.action==='resume') await validateScheduleBinding(schedules.job(scope,id));
      schedules.change(scope,id,req.method==='DELETE'?'delete':body.action,body.rev);
      return json(res,200,{ok:true});
    }
  }
  return json(res,405,{error:'METHOD_NOT_ALLOWED'});
}

async function withScheduleScope(job, fn) {
  if (!job.scope) return collectionContext.run(defaultScope, () => fn(null));
  const collection = await collections.get(job.scope);
  return collectionContext.run(defaultScope, () => fn({
    collection,
    project: { id: collection.id, name: collection.name, path: collection.path },
    client: defaultCodex,
  }));
}

async function validateScheduleThreadScope(scope, thread) {
  if (!path.isAbsolute(thread.cwd)) throw scopeError('THREAD_CWD_UNAVAILABLE','目标会话没有可核验的绝对工作目录。',409);
  const backingOwner = neutralThreadsFor(config.stateDir).findByCodexThreadId(thread.id);
  if (backingOwner || thread.source?.subagent || thread.attachedThreadParentId) {
    throw scopeError('SCHEDULE_TARGET_UNAVAILABLE','内部会话不能用作普通定时任务的目标。',409);
  }
  const owner = resolveCollectionForThreadSync(thread.id, thread.cwd);
  if (scope?.collection) {
    if (!owner || owner.id !== scope.collection.id) {
      throw scopeError('THREAD_PROJECT_MISMATCH','目标会话不属于此任务所属的项目集合。',403);
    }
  } else {
    if (owner) throw scopeError('THREAD_COLLECTION_MISMATCH','目标会话已归入项目集合。',409);
    await collections.assertPathOutsideCollections(thread.cwd, { allowAncestor: true });
    assertSandboxWritable(thread.id);
    const sandbox = sandboxSessions.get(thread.id);
    if (sandbox?.cwd && resolvedPath(sandbox.cwd) !== resolvedPath(thread.cwd))
      throw scopeError('SCHEDULE_SANDBOX_MISMATCH','目标日清会话的工作目录不一致，本次未发送。',409);
  }
}

function assertBoundScheduleSupport() {
  for (const method of ['thread/read','thread/resume']) {
    if (!registry.getRequest(method) || !methodAllowed(method))
      throw scopeError('SCHEDULE_TARGET_UNAVAILABLE','当前官方运行时不支持继续指定会话。',503);
  }
}

async function validateScheduleBinding(job) {
  const targetThreadId = scheduleTargetThreadId(job.targetThreadId);
  const compSpec = companionForScheduleModel(job.model);
  if (compSpec) {
    const adapter = companionsHub?.[compSpec.key];
    if (!adapter?.enabled) throw scopeError(compSpec.disabledCode, compSpec.disabledMsg, 503);
    if (!targetThreadId) return null;
    const parsed = parseCompanionScheduleThread(targetThreadId);
    if (!parsed || parsed.key !== compSpec.key) {
      throw scopeError('SCHEDULE_TARGET_UNAVAILABLE', `${compSpec.defaultName} 任务只能绑定对应会话（${compSpec.prefix}<id>）或每次新建。`, 400);
    }
    const existing = (adapter.listThreads() || []).find((t) => t.id === parsed.rawId);
    if (!existing) {
      throw scopeError('SCHEDULE_TARGET_UNAVAILABLE', `${compSpec.defaultName} 目标会话不存在或属于内部任务，请重新选择。`, 400);
    }
    const fallbackTitle = String(job.targetThreadTitle || '').trim() || (parsed.rawId === 'main' ? compSpec.defaultMainTitle : parsed.rawId);
    return { id: parsed.wireId, title: existing?.title || fallbackTitle, cwd: '' };
  }
  if (!targetThreadId) return;
  if (parseCompanionScheduleThread(targetThreadId)) {
    throw scopeError('SCHEDULE_TARGET_UNAVAILABLE', '当前所选模型不能绑定云端伙伴会话，请切换对应模型或选择工作区会话。', 400);
  }
  assertBoundScheduleSupport();
  return withScheduleScope(job,async (scope,signal) => {
    // Check platform-owned neutral threads first, then fall back to official Codex
    // directly so deleted native conversations never pass validation.
    const neutralRec = neutralThreadsFor(config.stateDir).get(targetThreadId);
    let rawThread;
    if (neutralRec) {
      rawThread = neutralThreadsFor(config.stateDir).toWireThread(neutralRec, {
        active: externalBridge.activeTurn(targetThreadId, config.stateDir),
      });
    } else {
      const result = await (scope?.client || defaultCodex).request('thread/read',{threadId:targetThreadId,includeTurns:false},10000,signal);
      rawThread = result?.thread;
    }
    const thread = checkScheduleTarget(rawThread,targetThreadId);
    await validateScheduleThreadScope(scope,thread);
    rememberScheduleNativeThreadExistence(job.scope || '', thread.id, true);
    return {id:thread.id,title:scheduleThreadTitle(thread),cwd:thread.cwd};
  });
}

function scheduleThreadTitle(thread) {
  for (const field of [thread.name, thread.title, thread.preview]) {
    const title = stripHandoffBlocks(String(field || '').trim()).replace(/\s+/g,' ').trim();
    if (title && !/^(?:<!--\s*CWEB_HANDOFF_START|\[Workspace Snapshot\b)/i.test(title)) return title.slice(0,160);
  }
  return '';
}

async function listScheduleTargets(job, cursor) {
  if (cursor && (cursor.length>4096 || /[\u0000-\u001f\u007f]/.test(cursor))) throw scopeError('INVALID_CURSOR','无效的会话分页位置。',400);
  // The native cursor skips the entire first batch, including any platform
  // rows merged into it. Page that merged batch before advancing upstream.
  const mergedCursor = /^oweb-merged:(\d{1,9})$/.exec(cursor || '');
  if (mergedCursor && Number(mergedCursor[1]) <= 0) throw scopeError('INVALID_CURSOR','无效的会话分页位置。',400);
  const offset = Number(mergedCursor?.[1] || 0);
  const properties = registry.getRequest('thread/list')?.paramsSchema?.properties;
  if (!properties || !methodAllowed('thread/list')) throw scopeError('SCHEDULE_TARGET_UNAVAILABLE','当前官方运行时不支持读取会话列表。',503);
  return withScheduleScope(job,async (scope,signal) => {
    const params={};
    if (properties.limit) params.limit=50;
    if (properties.archived) params.archived=false;
    if (properties.useStateDbOnly) params.useStateDbOnly=true;
    if (cursor && !offset) {
      if (!properties.cursor) throw scopeError('SCHEDULE_TARGET_UNAVAILABLE','当前运行时不支持会话分页。',503);
      params.cursor=cursor;
    }
    await guardCollectionRequest('thread/list',params);
    const neutralStore = neutralThreadsFor(config.stateDir);
    let result;
    if (codexAvailable) {
      const nativeRes = await (scope?.client || defaultCodex).request('thread/list',params,10000,signal);
      result = neutralStore.mergeIntoListResult(nativeRes, params, {
        activeTurnFor: (tid) => externalBridge.activeTurn(tid, config.stateDir),
      });
    } else {
      result = neutralStore.list(params, {
        activeTurnFor: (tid) => externalBridge.activeTurn(tid, config.stateDir),
        paginate: true,
      });
    }
    const records=result?.data || result?.threads || result?.items;
    if (!Array.isArray(records)) throw scopeError('SCHEDULE_TARGET_UNAVAILABLE','会话列表响应无法核验。',503);
    const targets=[];
    for (const item of records.slice(offset,offset+50)) {
      if (nativeThreadArchived(item)===true) continue;
      // The native archive partition is authoritative even on schemas whose
      // Thread objects omit archived/path. Saving still performs a fresh read.
      const thread=properties.archived ? {...item,archived:false} : item;
      try {
        const id=scheduleTargetThreadId(thread?.id);
        checkScheduleTarget(thread,id);
        await validateScheduleThreadScope(scope,thread);
        targets.push({id,title:scheduleThreadTitle(thread),cwd:thread.cwd});
      } catch (error) {
        if (error.status===400 || ['SCHEDULE_TARGET_UNAVAILABLE','SCHEDULE_TARGET_ARCHIVED','SCHEDULE_TARGET_UNVERIFIED','SCHEDULE_TARGET_READ_ONLY','THREAD_CWD_UNAVAILABLE','THREAD_PROJECT_MISMATCH','THREAD_COLLECTION_MISMATCH','CONVERSATION_COLLECTION_OVERLAP','ROOT_NESTED_COLLECTION','COLLECTION_LOCAL_MOUNT_UNSUPPORTED','SANDBOX_CLEANING','SCHEDULE_SANDBOX_MISMATCH'].includes(error.code)) continue;
        throw error;
      }
    }
    return {targets,nextCursor:offset+50 < records.length ? `oweb-merged:${offset+50}` : result.nextCursor || null};
  });
}

async function scheduleTargetBusy(threadId) {
  return isThreadBusyInCurrentScope(threadId)
    || officialInputInFlight.has(scheduleThreadKey(threadId))
    || queueDispatchInFlight.has(externalBridge.runKey(threadId,config.stateDir))
    || Boolean((await externalBridge.getQueuedPrompts(threadId,config.stateDir)).length);
}

async function dispatchSchedule({id,job}) {
  const compSpec = companionForScheduleModel(job.model);
  if (compSpec) {
    const adapter = companionsHub?.[compSpec.key];
    if (!adapter?.enabled) throw Error(compSpec.disabledMsg);
    const targetThreadId = scheduleTargetThreadId(job.targetThreadId);
    let compThreadId;
    if (targetThreadId) {
      const parsed = parseCompanionScheduleThread(targetThreadId);
      if (!parsed || parsed.key !== compSpec.key) throw Error(`无效的 ${compSpec.defaultName} 目标会话编号。`);
      compThreadId = parsed.rawId;
      if (!adapter.listThreads().some(t => t.id === compThreadId)) {
        throw Error(`${compSpec.defaultName} 目标会话已移除，请重新绑定。`);
      }
    } else {
      compThreadId = `sched-${id.slice(0, 8)}`;
    }
    const onlineInfo = adapter.isOnline(compThreadId);
    if (!onlineInfo?.online) throw Error(compSpec.offlineMsg);
    const wireThreadId = `${compSpec.prefix}${compThreadId}`;
    const reservationKey = scheduleThreadKey(wireThreadId);
    if (scheduleThreadReservations.has(reservationKey))
      throw Object.assign(scopeError('SCHEDULE_TARGET_BUSY',`目标 ${compSpec.defaultName} 会话已有任务正在派发，本次已跳过。`,409),{scheduleSkipped:true});
    const st = adapter.getThreadState(compThreadId);
    const isBusy = compSpec.key === 'muse'
      ? Boolean((st?.activeRun && st.activeRun.status !== 'error') || st?.blockingInteraction)
      : Boolean(st?.activeRun && ['queued', 'working', 'thinking', 'dispatched', 'waiting_human'].includes(st.activeRun.state));
    if (isBusy)
      throw Object.assign(scopeError('SCHEDULE_TARGET_BUSY',`目标 ${compSpec.defaultName} 会话正在处理其他任务，本次已跳过。`,409),{scheduleSkipped:true});
    const reservation = { runId: id, cwd: null, submitted: false };
    scheduleThreadReservations.set(reservationKey, reservation);
    try {
      schedules.attach(id, wireThreadId);
      const scheduledText = [
        `[Codex Web 定时任务自动触发 · ${job.name} · run_id=${id} · companion=${compSpec.key} · thread_id=${compThreadId}]`,
        compSpec.promptNote,
        '',
        job.prompt,
      ].join('\n');
      reservation.submitted = true;
      const out = await adapter.sendScheduled({
        threadId: compThreadId,
        title: job.targetThreadTitle || job.name,
        text: scheduledText,
        taskId: `cweb-sched-${id}`,
      });
      const turnId = out?.message?.turn_id;
      if (!turnId) throw Object.assign(Error(`${compSpec.defaultName} 未返回轮次编号`), { deliveryUncertain: true });
      if (compSpec.key === 'dots' && out.delivery?.status !== 'delivered') {
        throw Error(`Dots 事件投递失败：${out.delivery?.lastError || out.delivery?.status || 'unknown'}`);
      }
      if (compSpec.key === 'gemini' && (out.delivery?.ok === false || out.delivery?.status === 'failed')) {
        throw Error(`Gemini 唤醒信标投递失败：${out.delivery?.error || out.delivery?.lastError || out.delivery?.status || 'unknown'}`);
      }
      schedules.accepted(id, turnId);
      const snap = adapter.getTurnStatus({ threadId: compThreadId, turnId });
      const receipt = scheduleReceipt(compSpec, turnId, snap);
      if (receipt) schedules.observeTurn(wireThreadId, turnId, receipt.status, receipt.error?.message);
    } finally {
      if (scheduleThreadReservations.get(reservationKey) === reservation) scheduleThreadReservations.delete(reservationKey);
    }
    return;
  }
  assertScheduleWrite();
  return withScheduleScope(job,async (scope,signal) => {
    assertScheduleWrite();
    const model = job.model;
    const external = parseExternalModel(model);
    if (external && !externalBridge.hasModelAuth(external)) throw Error('请先在工作台设置中登录所选引擎。');
    const targetThreadId = scheduleTargetThreadId(job.targetThreadId);
    const reservationKey = targetThreadId ? scheduleThreadKey(targetThreadId) : '';
    if (reservationKey && scheduleThreadReservations.has(reservationKey))
      throw Object.assign(scopeError('SCHEDULE_TARGET_BUSY','目标会话已有任务正在派发，本次已跳过。',409),{scheduleSkipped:true});
    const reservation = reservationKey ? {runId:id,cwd:null,submitted:false} : null;
    if (reservationKey) scheduleThreadReservations.set(reservationKey,reservation);
    try {
      let thread, cwd;
      if (targetThreadId) {
        assertBoundScheduleSupport();
        const client = scope?.client || defaultCodex;
        const neutralStore = neutralThreadsFor(config.stateDir);
        const neutralRec = neutralStore.get(targetThreadId);
        const backingId = neutralRec?.codexThreadId;
        if (neutralRec) {
          // Platform metadata tracks external runs. A Codex client can also
          // start a turn independently, including during handoff preparation.
          reservation.readNeutral = async () => {
            let backing;
            if (backingId && codexAvailable) {
              const result = await client.request('thread/read',{threadId:backingId,includeTurns:false},10000,signal);
              backing = checkScheduleTarget(result?.thread,backingId,{idle:true,busy:await scheduleTargetBusy(backingId)});
            }
            const current = neutralStore.get(targetThreadId);
            if (!current || (backingId && current.codexThreadId !== backingId) || (backing && resolvedPath(backing.cwd) !== resolvedPath(current.cwd)))
              throw scopeError('SCHEDULE_TARGET_CHANGED','目标会话或工作目录已改变，本次未发送。',409);
            return neutralStore.toWireThread(current, { active: externalBridge.activeTurn(targetThreadId, config.stateDir) });
          };
        }
        thread = await prepareBoundScheduleThread(targetThreadId,{
          read: async threadId => {
            if (neutralRec) return { thread: await reservation.readNeutral() };
            return client.request('thread/read',{threadId,includeTurns:false},10000,signal);
          },
          busy: scheduleTargetBusy,
          validate: value => validateScheduleThreadScope(scope,value),
          resume: async (threadId, threadMeta) => {
            if (neutralRec && (external || !backingId)) return { thread: threadMeta };
            const codexTid = backingId || threadId;
            const resumeProps = registry.getRequest('thread/resume')?.paramsSchema?.properties || {};
            const raw = { threadId: codexTid };
            if (resumeProps.excludeTurns) raw.excludeTurns = true;
            if (resumeProps.model && threadMeta?.path) {
              const recordedModel = await readRecordedRolloutModel(threadMeta.path);
              if (recordedModel) raw.model = recordedModel;
            }
            const params = managedParams('thread/resume', raw);
            await guardCollectionRequest('thread/resume', params);
            assertScheduleWrite();
            const resumed = await client.request('thread/resume', params, config.rpcTimeoutMs, signal);
            if (!neutralRec) return resumed;
            if (resumed?.thread?.id !== codexTid)
              throw scopeError('SCHEDULE_TARGET_CHANGED','恢复会话后的身份不一致，本次未发送。',409);
            return { thread: { ...resumed.thread, id: threadId, cwd: resumed.thread.cwd || threadMeta?.cwd } };
          },
        });
        cwd=thread.cwd;
        reservation.cwd=cwd;
      } else {
        const allocated = scope ? null : await conversations.createDirectory();
        cwd = scope?.collection?.path || allocated.path;
        const start = managedParams('thread/start',{cwd,model,...(scope?.collection ? { collectionId: scope.collection.id } : {})});
        await guardCollectionRequest('thread/start',start);
        try { ({thread} = await requestOfficial('thread/start',start,signal)); }
        catch (e) {
          if (allocated && definiteConversationRejection(e)) await conversations.removeIfEmpty(allocated.path);
          throw e;
        }
        if (!thread?.id || resolvedPath(thread.cwd) !== resolvedPath(cwd)) throw Error('运行时没有确认预期的会话工作目录');
      }
      schedules.attach(id,thread.id);
      if (scope?.collection) rememberThreadCwd(thread.id, cwd);
      const raw = {threadId:thread.id, model,input:[{type:'text',text:job.prompt,text_elements:[]}]};
      if (registry.getRequest('turn/start')?.paramsSchema?.properties?.clientUserMessageId) raw.clientUserMessageId=id;
      if (registry.getRequest('turn/start')?.paramsSchema?.properties?.turnTrigger) raw.turnTrigger='scheduled';
      const params = managedParams('turn/start',raw);
      await guardCollectionRequest('turn/start',params);
      assertScheduleWrite();
      try {
        const result = await submittedInputs().submit('turn/start',params,()=>requestOfficial('turn/start',params,signal,id));
        if (!result?.turn?.id) throw Object.assign(Error('引擎未返回轮次编号'),{deliveryUncertain:true});
        schedules.accepted(id,result.turn.id);
        if (result.turn.status) schedules.observe(job.scope,{method:'turn/completed',params:{threadId:thread.id,turn:result.turn}});
      } catch (e) {
        if (e.scheduleNotDelivered !== true && (uncertainQueueDelivery(e) || signal?.aborted || (reservation?.submitted && !(e instanceof CodexRpcError)))) e.deliveryUncertain=true;
        throw e;
      }
    } finally {
      if (reservationKey && scheduleThreadReservations.get(reservationKey)===reservation) scheduleThreadReservations.delete(reservationKey);
    }
  });
}

async function recoverSchedule(run) {
  const compSpec = companionForScheduleModel(run.model);
  if (compSpec) {
    const adapter = companionsHub?.[compSpec.key];
    if (!adapter?.enabled) return null;
    const parsed = parseCompanionScheduleThread(run.thread);
    const tid = (parsed && parsed.key === compSpec.key) ? parsed.rawId : 'main';
    const snap = adapter.getTurnStatus({ threadId: tid, turnId: run.turn });
    return scheduleReceipt(compSpec, run.turn, snap, run.started);
  }
  return withScheduleScope(run,async (scope,signal) => {
    if (isExternalModel(run.model)) {
      const ledger = await externalBridge.readLedger(run.thread,config.stateDir,{readonly:true});
      const t = ledger?.externalTurns?.find(t => (t.turnId||t.id)===run.turn);
      return t && {...t,id:run.turn};
    }
    const client = scope?.client || defaultCodex;
    const codexThreadId = neutralThreadsFor(config.stateDir).resolveCodexThreadId(run.thread) || run.thread;
    const paginated = Boolean(registry.getRequest('thread/turns/list'));
    const {thread} = await client.request('thread/read',{threadId:codexThreadId,includeTurns:!paginated},10000,signal);
    await ensureLoadedThreadSubscription(client,thread,registry.getRequest('thread/resume'));
    if (paginated) return findNativeTurn(client, codexThreadId, run.turn, 10000, signal);
    return (thread.turns || []).find(t => t.id===run.turn);
  });
}


function scheduleCodexRestart() {
  if (!codexAvailable) return;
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
function authenticatedMcp(req, url) {
  if (authenticated(req)) return true;
  if (!config.token) return false;
  const authHeader = String(req.headers.authorization || '');
  const bearer = authHeader.toLowerCase().startsWith('bearer ') ? authHeader.slice(7).trim() : '';
  const queryToken = String(url?.searchParams?.get('token') || '').trim();
  const headerToken = String(req.headers['x-cweb-token'] || '').trim();
  const candidate = bearer || queryToken || headerToken;
  return Boolean(candidate && safeEqualText(candidate, config.token));
}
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
  if (req.method !== 'GET' && req.method !== 'HEAD') return false;
  const relative = pathname === '/' ? 'index.html' : pathname.slice(1);
  if (!relative || relative.includes('\0')) return false;
  const target = path.resolve(publicDir, relative);
  if (target !== publicDir && !target.startsWith(`${publicDir}${path.sep}`)) return false;
  let stat;
  try { stat = fs.statSync(target); } catch { return false; }
  if (!stat.isFile()) return false;
  const types = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.ico': 'image/x-icon', '.png': 'image/png', '.json': 'application/json; charset=utf-8' };
  const sandboxProxy = pathname === '/mcp-sandbox-proxy.html';
  const sandboxProxyResource = sandboxProxy || pathname === '/mcp-sandbox-proxy-runtime.js';
  const sandboxHeaders = sandboxProxyResource ? {
    'Content-Security-Policy': "default-src 'self'; img-src 'self' data: blob:; style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline'; connect-src 'self'; frame-src 'self' data: blob:; frame-ancestors 'self'; object-src 'none'; worker-src 'self' blob:; base-uri 'none'; form-action 'none'",
    // The outer proxy is intentionally sandboxed without allow-same-origin,
    // so its opaque origin cannot satisfy same-origin CORP.
    'Cross-Origin-Resource-Policy': 'cross-origin',
  } : {};
  const responseHeaders = secureHeaders({ ...sandboxHeaders, 'Content-Type': types[path.extname(target)] || 'application/octet-stream', 'Content-Length': stat.size, 'Cache-Control': 'no-store' });
  if (pathname === '/' || pathname === '/index.html') {
    const viewer = viewerFrameOrigin(hostConfig.cloudBrowserUrl);
    const csp = responseHeaders['Content-Security-Policy'].replace("worker-src 'none'","worker-src 'self'");
    responseHeaders['Content-Security-Policy'] = viewer
      ? csp.replace("frame-src 'self' data:;", "frame-src 'self' data: " + viewer + ";")
      : csp;
  }
  if (sandboxProxy) {
    // A sandboxed frame has an opaque ancestor origin, so SAMEORIGIN/`self`
    // would reject the proxy before its runtime can send the MCP handshake.
    delete responseHeaders['X-Frame-Options'];
    responseHeaders['Content-Security-Policy'] = responseHeaders['Content-Security-Policy'].replace("frame-ancestors 'self'", 'frame-ancestors *');
  }
  res.writeHead(200, responseHeaders);
  if (req.method === 'HEAD') {
    res.end();
    return true;
  }
  pipeline(fs.createReadStream(target), res, () => {});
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
  const rawParams = jsonObjectParams(method, params);
  const forceSandbox = rawParams.__cwebSandbox === true;
  delete rawParams.__cwebSandbox;
  const supportsConfig = Boolean(registry.getRequest(method)?.paramsSchema?.properties?.config);
  const value = nativeCompactionParams(method, rawParams, () => contextSettings.get(),
    controlState.webWriteEnabled !== false && config.accessProfile !== 'read',
    supportsConfig);
  const inCollectionScope = typeof collectionContext !== 'undefined' ? Boolean(collectionContext.getStore()?.collection) : false;
  if (
    !inCollectionScope
    && ['thread/start', 'thread/resume'].includes(method)
    && supportsConfig
    && typeof sandboxSessions !== 'undefined'
    && (forceSandbox || (value.threadId && sandboxSessions.has(String(value.threadId))))
  ) {
    const prevCfg = value.config && typeof value.config === 'object' && !Array.isArray(value.config) ? value.config : {};
    const prevFeatures = prevCfg.features && typeof prevCfg.features === 'object' && !Array.isArray(prevCfg.features) ? prevCfg.features : {};
    value.config = {
      ...prevCfg,
      features: {
        ...prevFeatures,
        hooks: false,
      },
    };
  }
  if (method === 'thread/start' && dynamicToolHost.size && !inCollectionScope) {
    if (value.dynamicTools !== undefined) {
      const error = new Error('thread/start.dynamicTools is managed by CWEB_DYNAMIC_TOOLS_FILE on this gateway');
      error.status = 409; error.code = 'DYNAMIC_TOOLS_MANAGED_BY_GATEWAY'; throw error;
    }
    value.dynamicTools = dynamicToolHost.specs;
  }
  if (!inCollectionScope && method === 'thread/start' && config.experimental && registry.getRequest(method)?.paramsSchema?.properties?.dynamicTools) {
    value.dynamicTools = appendScheduleTool(value.dynamicTools);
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
  const attachmentThreadId = encodedAttachmentHeader(req, 'X-CWEB-Thread-Id', { required: false });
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

  if (!collectionContext.getStore()?.collection) {
    trackedAttachmentWorkspaces.add(path.resolve(workspace));
    try { rememberAttachmentWorkspace(config.stateDir, workspace); } catch (error) { console.error(`Could not record attachment workspace: ${error.message}`); }
  }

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
    if (typeof codexAvailable === 'undefined' || codexAvailable) {
      await requestOfficial('fs/createDirectory', { path: path.dirname(filePath), recursive: true }, disconnect.signal);
      const params = { path: filePath, dataBase64 };
      if (!collectionContext.getStore()?.collection && hostConfig.codexTransport === 'websocket') {
        await writeAttachmentViaStdio(config, params, disconnect.signal);
      } else {
        // Collection runtimes already use stdio inside their own isolated
        // launcher. Never replace those clients with an unisolated helper.
        await requestOfficial('fs/writeFile', params, disconnect.signal);
      }
    } else {
      await fs.promises.mkdir(path.dirname(filePath), { recursive: true, mode: 0o700 });
      await fs.promises.writeFile(filePath, Buffer.from(dataBase64, 'base64'), { mode: 0o600 });
    }
    const contentType = String(req.headers['content-type'] || 'application/octet-stream').split(';', 1)[0].slice(0, 128);
    indexConversationFiles('upload', filePath);
    let localImagePreviewReady = false;
    if (/^image\/(png|jpeg|jpg|webp|gif|bmp)$/i.test(contentType)) {
      // Register only bytes already accepted by the official upload path. Never
      // turn a history-provided localImage path into an arbitrary file read.
      try { localImagePreviewReady = Boolean(await historyAssets().registerLocalImage(filePath, Buffer.from(dataBase64, 'base64'), contentType)); }
      catch { /* Optional presentation cache must not hide a successful upload. */ }
    }
    if (!collectionContext.getStore()?.collection && typeof sandboxSessions !== 'undefined') {
      let sandboxMatchTid = attachmentThreadId && sandboxSessions.has(attachmentThreadId) ? attachmentThreadId : '';
      if (!sandboxMatchTid) {
        const resolvedWs = path.resolve(workspace);
        const byDir = sandboxSessions.list().find((s) => s.sandboxDir && path.resolve(s.sandboxDir) === resolvedWs);
        if (byDir) sandboxMatchTid = byDir.threadId;
      }
      if (sandboxMatchTid) sandboxSessions.recordAttachment(sandboxMatchTid, filePath);
    }
    return json(res, 200, {
      attachment: {
        path: filePath,
        name: originalName,
        storedName: path.basename(filePath),
        type: contentType,
        localImagePreviewReady,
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

const sandboxFinalizing = new Set();
function assertThreadNotRollingOver(threadId) {
  if (threadRolloverInFlight.has(config.stateDir + ':' + threadId)) {
    throw scopeError('ROLLOVER_IN_PROGRESS', '会话正在轮换，本次操作未提交。请稍后使用新会话。', 409);
  }
}
function assertSandboxWritable(threadId) {
  const id = String(threadId || '');
  assertThreadNotRollingOver(id);
  if (!collectionContext.getStore()?.collection && (sandboxFinalizing.has(id) || sandboxSessions.get(id)?.cleanup)) {
    throw Object.assign(new Error('日清会话正在清理，请稍后使用更新后的会话；此次消息未提交。'), { status: 409, code: 'SANDBOX_CLEANING' });
  }
}
async function sandboxStillIdle(entry) {
  const current = sandboxSessions.get(entry.threadId);
  if (!current || current.lastActiveAt !== entry.lastActiveAt || isThreadBusyInCurrentScope(entry.threadId)) return false;
  if (queueDispatchInFlight.has(externalBridge.runKey(entry.threadId, config.stateDir))) return false;
  if ((await externalBridge.getQueuedPrompts(entry.threadId, config.stateDir)).length) return false;
  const threadCodex = resolveCodexClientForThread(entry.threadId, config.stateDir);
  if (!threadCodex) return true;
  try {
    const response = await threadCodex.request('thread/read', { threadId: entry.threadId, includeTurns: false }, config.rpcTimeoutMs);
    const status = officialStatusKey(response?.thread?.status);
    return ['idle', 'notloaded', 'archived'].includes(status);
  } catch (error) {
    if (entry.cleanup && isMissingRolloutError(error)) return true;
    throw error;
  }
}
async function hasSandboxScratchEntries(sandboxDir) {
  if (!sandboxDir) return false;
  await inspectOwnedLocalTree(sandboxDir);
  try {
    return (await fs.promises.readdir(sandboxDir)).length > 0;
  } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
  }
}
let sandboxSweepInFlight = null;
async function sweepSandboxSessions({ nowMs = Date.now() } = {}) {
  if (sandboxSweepInFlight) return sandboxSweepInFlight;
  sandboxSweepInFlight = (async () => {
    const outcomes = [];
    if (shuttingDown || externalBridge.shuttingDown || ((typeof codexAvailable === 'undefined' || codexAvailable) && !codex.isReady())) return outcomes;
    if (!controlState.webWriteEnabled || config.accessProfile === 'read') return outcomes;
    for (const entry of sandboxSessions.list()) {
      const tid = entry.threadId;
      if (shuttingDown || externalBridge.shuttingDown) break;
      if (!entry.cleanup && nowMs - entry.lastActiveAt < sandboxSessions.idleMs) continue;
      try {
        if (!await sandboxStillIdle(entry)) continue;
        const neutralStore = typeof neutralThreadsFor === 'function' ? neutralThreadsFor(config.stateDir) : null;
        const neutralRec = neutralStore ? neutralStore.get(tid) : null;
        const threadCodex = typeof resolveCodexClientForThread === 'function' ? resolveCodexClientForThread(tid, config.stateDir) : codex;
        let cleanup = entry.cleanup;
        if (!cleanup) {
          const nativeThread = threadCodex
            ? await readSandboxNativeContext(threadCodex, tid)
            : { id: tid, name: neutralRec?.name || null, cwd: neutralRec?.cwd || entry.cwd || config.workspace, model: neutralRec?.model || '', reasoningEffort: neutralRec?.reasoningEffort || '', turns: [] };
          const ledger = await externalBridge.readLedger(tid, config.stateDir, { readonly: true });
          const saved = modelSettings.get().threads?.[tid] || {};
          const title = entry.cycleTitle || nativeThread?.name || ledger.threadName || '日清会话';
          const cwd = String(nativeThread?.cwd || ledger.cwd || entry.cwd || config.workspace);
          const hasConversationTurns = Boolean(nativeThread.turns.length || ledger.externalTurns.length);
          if (!hasConversationTurns && !entry.attachmentPaths.length && !await hasSandboxScratchEntries(entry.sandboxDir)) { outcomes.push({threadId:tid,action:'noop_clean_cycle'}); continue; }
          // A user can return while history is being read. Recheck
          // activity and queues, then guard Web writes through finalization.
          sandboxFinalizing.add(tid);
          if (!await sandboxStillIdle(entry)) continue;
          const archive = hasConversationTurns
            ? sandboxHistory.save(entry.historyKey || tid, tid, [...nativeThread.turns, ...ledger.externalTurns])
            : { groupId: entry.historyKey || tid };
          const rotatesSandboxDir = Boolean(entry.sandboxDir && path.resolve(cwd) === path.resolve(entry.sandboxDir));
          const allocationId = rotatesSandboxDir ? randomUUID() : null;
          const nextSandboxDir = allocationId ? path.join(conversations.sandboxRootPath(), `sandbox-${allocationId}`) : null;
          const nextCwd = nextSandboxDir || cwd;
          cleanup = { cwd, nextCwd, nextSandboxDir, allocationId, title, historyKey: archive.groupId, distillStatus: 'memorybridge_pending', wroteMemory: false,
            model: saved.model || ledger.lastModel || nativeThread.model || '',
            effort: saved.effort || ledger.lastEffort || nativeThread.reasoningEffort || '', pinned: Boolean(saved.pinned) };
          // Persist ownership before creating scratch files or submitting a new thread.
          sandboxSessions.patch(tid, { cleanup, maintenanceError: null });
        }
        sandboxFinalizing.add(tid);
        if (cleanup.replacementPending) throw new Error('Replacement submission unconfirmed; old conversation retained, no automatic replay');
        if (!cleanup.manual && !cleanup.newThreadId) {
          if (cleanup.allocationId) {
            if (path.join(conversations.sandboxRootPath(), `sandbox-${cleanup.allocationId}`) !== cleanup.nextSandboxDir) throw new Error('Sandbox root changed during cleanup');
            const allocated = await conversations.createSandboxDirectory({ allocationId: cleanup.allocationId });
            if (allocated.path !== cleanup.nextSandboxDir) throw new Error('Sandbox root changed during cleanup');
          }
          cleanup.replacementPending = true;
          sandboxSessions.patch(tid, { cleanup, maintenanceError: null });
          const started = await sendOfficialWithContextPolicy('thread/start', managedParams('thread/start', { cwd: cleanup.nextCwd || cleanup.cwd,
            ...(cleanup.model ? { model: cleanup.model } : {}), __cwebSandbox: true }));
          cleanup.newThreadId = String(started?.thread?.id || started?.id || '');
          if (!cleanup.newThreadId) throw new Error('Official replacement thread missing');
          cleanup.replacementPending = false;
          sandboxSessions.patch(tid, { cleanup, maintenanceError: null });
        }
        if (cleanup.newThreadId) {
          await sendOfficialWithContextPolicy('thread/name/set', { threadId: cleanup.newThreadId, name: cleanup.title });
          modelSettings.update({ threadId: cleanup.newThreadId, ...(cleanup.model ? { model: cleanup.model } : {}), ...(cleanup.effort ? { effort: cleanup.effort } : {}), pinned: cleanup.pinned });
          if (isExternalModel(cleanup.model)) await externalBridge.setExternalThreadModel(cleanup.newThreadId, cleanup.model, cleanup.effort || null, config.stateDir);
        }
        if (threadCodex) {
          await threadCodex.request('thread/delete', { threadId: tid }, config.rpcTimeoutMs).catch(error => { if (!isMissingRolloutError(error)) throw error; });
        }
        if (neutralRec) neutralStore.remove(tid);
        const artifacts = await externalBridge.deleteLedger(tid, config.stateDir, null);
        const extraThreadIds = neutralRec?.codexThreadId ? [neutralRec.codexThreadId] : [];
        if (cleanup.manual) purgePendingSpoolForSessions([tid, ...extraThreadIds, ...(artifacts?.sessionIds || [])]);
        await purgeThreadArtifacts({ threadId: tid, extraThreadIds, cwd: cleanup.cwd,
          sandboxDir: cleanup.newThreadId && path.resolve(cleanup.nextCwd || cleanup.cwd) === path.resolve(entry.sandboxDir || '/') ? null : entry.sandboxDir,
          attachmentPaths: [...entry.attachmentPaths, ...(artifacts?.attachmentPaths || [])], codexHomes: [hostCodexHome()],
          historyAssetsStore: historyAssets(), submittedInputsStore: submittedInputs(), conversationsStore: conversations });
        await externalBridge.finishLedgerDeletion(tid, config.stateDir);
        scopeState().tokenUsageByThread?.delete(tid); scopeState().threadNames?.delete(tid); nativeCollaborationModeMap().delete(tid);
        modelSettings.update({ threadId: tid, model: null, pinned: false });
        if (cleanup.newThreadId) {
          const replacementCwd = cleanup.nextCwd || cleanup.cwd;
          const replacementSandboxDir = cleanup.nextSandboxDir !== undefined
            ? cleanup.nextSandboxDir
            : (entry.sandboxDir && path.resolve(replacementCwd) === path.resolve(entry.sandboxDir) ? entry.sandboxDir : null);
          sandboxSessions.replace(tid, cleanup.newThreadId, { mode: entry.mode, cwd: replacementCwd, sandboxDir: replacementSandboxDir, cycleTitle: cleanup.title, historyKey: cleanup.historyKey || entry.historyKey });
          const thread = applySavedThreadModel({ id: cleanup.newThreadId, cwd: replacementCwd, name: cleanup.title, model: cleanup.model, status: { type: 'idle' }, turns: [] });
          pushEvent('sandboxSessionCycled', { oldThreadId: tid, newThreadId: cleanup.newThreadId, thread, distillStatus: cleanup.distillStatus });
          outcomes.push({ threadId: tid, action: 'cycled', newThreadId: cleanup.newThreadId, distillStatus: cleanup.distillStatus, wroteMemory: cleanup.wroteMemory });
        } else {
          if (cleanup.manual) sandboxHistory.remove(entry.historyKey);
          sandboxSessions.remove(tid);
          pushEvent('sandboxSessionPurged', { threadId: tid, manual: false, distillStatus: cleanup.distillStatus });
          outcomes.push({ threadId: tid, action: 'purged', distillStatus: cleanup.distillStatus, wroteMemory: cleanup.wroteMemory });
        }
      } catch (error) {
        const message = String(error?.message || error);
        try {
          if (sandboxSessions.has(tid)) sandboxSessions.patch(tid, { maintenanceError: message });
        } catch (persistError) { console.error(`[sandbox-sweep] error receipt failed: ${persistError?.message || persistError}`); }
        console.error(`[sandbox-sweep] ${tid}: ${message}`);
        outcomes.push({ threadId: tid, action: 'deferred', error: message });
      } finally { sandboxFinalizing.delete(tid); }
    }
    return outcomes;
  })().finally(() => { sandboxSweepInFlight = null; });
  return sandboxSweepInFlight;
}

let attachmentMaintenanceInFlight = null;
async function runAttachmentMaintenanceOnce() {
  if (shuttingDown) return null;
  if (attachmentMaintenanceInFlight) return attachmentMaintenanceInFlight;
  try {
    attachmentMaintenanceInFlight = (async () => {
      let removed = 0;
      let stagingRemoved = 0;
      try {
        // Unified local collections register their workspace directories in
        // attachment-workspaces.json, so host attachment cleanup covers both
        // ordinary and collection uploads with the same 7-day retention policy.
        const hostRes = pruneTrackedAttachmentArtifacts(hostConfig.stateDir, { fallbackWorkspaces: [...trackedAttachmentWorkspaces] });
        if (hostRes.deferred) console.error(`Attachment maintenance deferred: ${hostRes.deferred}`);
        removed += hostRes.removed.length;
        stagingRemoved += hostRes.stagingRemoved.length;
      } catch (error) {
        console.error('[attachments] cleanup failed', error.code || error.message);
      }
      try {
        const previews = await conversationFiles.prune({ removeUploadImages: files => historyAssets().removeLocalImages(files) });
        removed += previews.removed;
      } catch (error) {
        console.error('[conversation-files] cleanup failed', (error.errors || [error]).map(e => e.code || e.name));
      }
      try {
        const staleOutputs = conversationFiles.pruneUnregisteredOutputs();
        removed += staleOutputs.removedFiles + staleOutputs.removedDirs;
      } catch (error) {
        console.error('[conversation-files] output cleanup failed', error.code || error.message);
      }
      if (removed || stagingRemoved) {
        console.log(`Removed ${removed} expired attachment artifact(s) and ${stagingRemoved} upload staging file(s)`);
      }
      return { removed, stagingRemoved };
    })();
    return await attachmentMaintenanceInFlight;
  } catch (error) {
    console.error(`Attachment maintenance failed: ${error?.message || error}`);
    return null;
  } finally { attachmentMaintenanceInFlight = null; }
}

let hostLifecycleInFlight = null;
let lastHostMaintenanceExtras = null;
let lifecycleContinuationTimer = null;
async function runHostLifecycleMaintenanceOnce({ referencesOnly = false } = {}) {
  if (shuttingDown || externalBridge.shuttingDown) return null;
  if (hostLifecycleInFlight) return hostLifecycleInFlight;
  let latestAllStateDirs = [hostConfig.stateDir];
  let latestCodexHomes = [hostCodexHome()];
  try {
    hostLifecycleInFlight = (async () => {
      const codexHomes = [hostCodexHome()];
      const geminiHomes = [externalBridge.getGeminiHome()];
      const dshHomes = [externalBridge.getDshHome()];
      latestAllStateDirs = [hostConfig.stateDir];
      latestCodexHomes = [...codexHomes];
      const envObj = typeof process !== 'undefined' ? process.env : {};
      const parsedArchivedDays = Number(envObj.CWEB_ARCHIVED_SESSION_RETENTION_DAYS);
      const archivedSessionRetentionDays = Number.isFinite(parsedArchivedDays) && parsedArchivedDays >= 0
        ? parsedArchivedDays
        : 30;
      const parsedUngatedDays = Number(envObj.CWEB_ORPHAN_UNGATED_FALLBACK_DAYS);
      const orphanUngatedFallbackDays = Number.isFinite(parsedUngatedDays) && parsedUngatedDays >= 7
        ? parsedUngatedDays
        : 0;
      return runCodexWebLifecycleMaintenance({
        stateDir: hostConfig.stateDir,
        additionalStateDirs: [],
        codexHomes,
        codexLogDirs: [],
        geminiHomes,
        dshHomes,
        externalBridge,
        codexClient: (typeof defaultCodex !== 'undefined' && defaultCodex?.isReady?.()) ? defaultCodex : null,
        neutralThreadStore: typeof neutralThreadsFor === 'function' ? neutralThreadsFor(hostConfig.stateDir) : null,
        historyAssetsStore: typeof historyAssets === 'function' ? historyAssets() : null,
        submittedInputsStore: typeof submittedInputs === 'function' ? submittedInputs() : null,
        referenceGraphComplete: true,
        homeReferenceScopes: {},
        referencesOnly,
        archivedSessionRetentionDays,
        orphanUngatedFallbackDays,
      });
    })();
    const result = await hostLifecycleInFlight;
    // Keep service failures distinguishable from disabled features and empty passes.
    // Raw errors may contain private endpoints or paths, so persist only fixed labels.
    const maintenanceStatus = {};
    const warn = (key, state = 'error') => {
      maintenanceStatus[key] = state;
      if (result && typeof result === 'object') {
        const label = 'maintenance_' + key + '_' + state;
        const warnings = result.warnings ??= [];
        if (!warnings.includes(label)) warnings.push(label);
      }
    };
    const runComponent = async (key, api) => {
      if (api.enabled === false) {
        maintenanceStatus[key] = 'disabled';
        return null;
      }
      try {
        const data = await api.runMaintenance();
        if (data?.ok === false && Number.isSafeInteger(data.file_errors) && data.file_errors > 0) {
          warn(key, 'partial');
          return data;
        }
        if (!data || typeof data !== 'object' || data.ok === false) {
          warn(key, data ? 'error' : 'unavailable');
          return null;
        }
        maintenanceStatus[key] = data.cache_deferred ? 'cache_deferred' : 'ok';
        return data;
      } catch {
        warn(key);
        return null;
      }
    };
    if (!referencesOnly && typeof museJarvisApi === 'function' && typeof museJarvisApi.runMaintenance === 'function') {
      const museMaint = await runComponent('muse', museJarvisApi);
      if (museMaint && result && typeof result === 'object') {
        result.museMaintenance = museMaint;
        result.ephemeralRemoved = Number(result.ephemeralRemoved || 0)
          + Number(museMaint.downloads_removed || 0)
          + Number(museMaint.media_removed || 0)
          + Number(museMaint.stale_tmp_removed || 0)
          + Number(museMaint.thumbnails_removed || 0)
          + Number(museMaint.profile_cache_removed || 0)
          + Number(museMaint.debug_removed || 0);
        result.ephemeralBytesSaved = Number(result.ephemeralBytesSaved || 0) + Number(museMaint.bytes_saved || 0);
      }
    }
    if (!referencesOnly && typeof cloudBrowserApi === 'function' && typeof cloudBrowserApi.runMaintenance === 'function') {
      const cbMaint = await runComponent('cloud_browser', cloudBrowserApi);
      if (cbMaint && result && typeof result === 'object') {
        result.cloudBrowserMaintenance = cbMaint;
        result.ephemeralRemoved = Number(result.ephemeralRemoved || 0)
          + Number(cbMaint.cache_removed || 0)
          + Number(cbMaint.downloads_removed || 0);
        result.ephemeralBytesSaved = Number(result.ephemeralBytesSaved || 0) + Number(cbMaint.bytes_saved || 0);
      }
    }
    if (!referencesOnly && typeof dotsBridgeApi === 'function' && typeof dotsBridgeApi.runMaintenance === 'function') {
      const dotsMaint = await runComponent('dots', dotsBridgeApi);
      if (dotsMaint && result && typeof result === 'object') {
        result.dotsMaintenance = dotsMaint;
        result.ephemeralRemoved = Number(result.ephemeralRemoved || 0)
          + Number(dotsMaint.pruned_media || 0)
          + Number(dotsMaint.stale_tmp_removed || 0);
        result.ephemeralBytesSaved = Number(result.ephemeralBytesSaved || 0) + Number(dotsMaint.bytes_saved || dotsMaint.bytesSaved || 0);
      }
    }
    if (!referencesOnly && typeof geminiBridgeApi === 'function' && typeof geminiBridgeApi.runMaintenance === 'function') {
      const geminiMaint = await runComponent('gemini', geminiBridgeApi);
      if (geminiMaint && result && typeof result === 'object') {
        result.geminiMaintenance = geminiMaint;
        result.ephemeralRemoved = Number(result.ephemeralRemoved || 0)
          + Number(geminiMaint.pruned_media || 0)
          + Number(geminiMaint.stale_tmp_removed || 0);
        result.ephemeralBytesSaved = Number(result.ephemeralBytesSaved || 0) + Number(geminiMaint.bytes_saved || geminiMaint.bytesSaved || 0);
      }
    }
    if (!referencesOnly && typeof taskNotifications !== 'undefined' && taskNotifications?.store && typeof taskNotifications.store.prune === 'function') {
      try { taskNotifications.store.prune(); } catch { warn('notifications'); }
    }
    if (!referencesOnly && result && typeof result === 'object') {
      if (typeof pruneStateArtifacts === 'function') {
        try {
          const stateMaint = pruneStateArtifacts(hostConfig.stateDir);
          if (stateMaint?.fileErrors) warn('state_artifacts', 'partial');
          result.stateArtifactsRemoved = Number(stateMaint?.removed?.length || 0);
          if (result.stateArtifactsRemoved > 0) {
            result.ephemeralRemoved = Number(result.ephemeralRemoved || 0) + result.stateArtifactsRemoved;
          }
        } catch { warn('state_artifacts'); }
      }
      if (typeof modelSettings !== 'undefined' && typeof modelSettings?.prune === 'function') {
        try {
          const liveScopeKeys = new Set([
            'default',
            ...collections.listSync().map((c) => modelScopeKey(c.id)),
          ]);
          const activeIds = [];
          if (externalBridge?.activeRuns instanceof Map) {
            for (const run of externalBridge.activeRuns.values()) {
              if (run?.threadId) activeIds.push(String(run.threadId));
            }
          }
          const collectionThreadIds = [...collections.threadIndex.keys()];
          const knownThreads = typeof collectKnownThreadIds === 'function'
            ? collectKnownThreadIds({
              stateDirs: latestAllStateDirs,
              codexHomes: latestCodexHomes,
              extraThreadIds: [...activeIds, ...collectionThreadIds],
            })
            : { complete: false, ids: null };
          if (!knownThreads.complete) warn('model_settings', 'partial');
          const msPruned = modelSettings.prune({
            liveScopeKeys,
            liveThreadIds: knownThreads.complete ? knownThreads.ids : null,
          });
          result.modelSettingsPruned = Number(msPruned?.removedScopes || 0) + Number(msPruned?.removedThreads || 0);
        } catch { warn('model_settings'); }
      }
      let scheduleExecutionsPruned = 0;
      if (typeof schedules !== 'undefined' && typeof schedules?.pruneExecutions === 'function') {
        try { scheduleExecutionsPruned = Number(schedules.pruneExecutions() || 0); } catch { warn('schedules'); }
      }
      result.scheduleExecutionsPruned = scheduleExecutionsPruned;
      let checkpointed = 0;
      const checkpointDb = (dbConn) => {
        if (!dbConn || typeof dbConn.exec !== 'function') return;
        try {
          dbConn.exec('PRAGMA wal_checkpoint(TRUNCATE)');
          checkpointed += 1;
        } catch {
          try {
            dbConn.exec('PRAGMA wal_checkpoint(PASSIVE)');
            checkpointed += 1;
          } catch { warn('sqlite'); }
        }
      };
      let sandboxHistoryPruned = 0;
      if (typeof sandboxHistory !== 'undefined' && typeof sandboxHistory?.pruneOrphanGroups === 'function' && typeof sandboxSessions !== 'undefined' && typeof sandboxSessions?.list === 'function') {
        try {
          const entries = sandboxSessions.list();
          if (Array.isArray(entries)) {
            const liveGroups = new Set(entries.map((e) => String(e?.historyKey || e?.id || '')).filter(Boolean));
            sandboxHistoryPruned = Number(sandboxHistory.pruneOrphanGroups(liveGroups) || 0);
          }
        } catch { warn('sandbox_history'); }
      }
      result.sandboxHistoryPruned = sandboxHistoryPruned;
      if (typeof schedules !== 'undefined') checkpointDb(schedules?.db);
      if (typeof taskNotifications !== 'undefined') checkpointDb(taskNotifications?.store?.db);
      if (typeof sandboxHistory !== 'undefined') {
        if (sandboxHistory?.database) {
          checkpointDb(sandboxHistory.database);
        } else if (typeof fs !== 'undefined') {
          try {
            const sbWal = path.join(hostConfig.stateDir, 'sandbox-history.sqlite-wal');
            if (fs.existsSync(sbWal) && fs.lstatSync(sbWal).size > 0) {
              checkpointDb(sandboxHistory.db());
            }
          } catch { warn('sandbox_sqlite'); }
        }
      }
      result.hostSqliteCheckpointed = checkpointed;
      result.maintenanceStatus = maintenanceStatus;
      lastHostMaintenanceExtras = {
        maintenanceStatus,
        ...(result.museMaintenance ? { museMaintenance: result.museMaintenance } : {}),
        ...(result.cloudBrowserMaintenance ? { cloudBrowserMaintenance: result.cloudBrowserMaintenance } : {}),
        ...(result.dotsMaintenance ? { dotsMaintenance: result.dotsMaintenance } : {}),
        ...(result.geminiMaintenance ? { geminiMaintenance: result.geminiMaintenance } : {}),
        stateArtifactsRemoved: Number(result.stateArtifactsRemoved || 0),
        modelSettingsPruned: Number(result.modelSettingsPruned || 0),
        scheduleExecutionsPruned,
        sandboxHistoryPruned,
        hostSqliteCheckpointed: checkpointed,
        lastFullFinishedAt: result.finishedAt || Date.now(),
      };
    } else if (referencesOnly && result && typeof result === 'object' && lastHostMaintenanceExtras) {
      Object.assign(result, lastHostMaintenanceExtras);
    }
    if (
      result && typeof result === 'object'
      && typeof fs !== 'undefined'
      && typeof process !== 'undefined'
      && typeof randomUUID === 'function'
      && hostConfig?.stateDir
      && fs.existsSync(hostConfig.stateDir)
    ) {
      try {
        const reportPath = path.join(hostConfig.stateDir, 'lifecycle-maintenance.json');
        const tmpReport = `${reportPath}.${process.pid}.${randomUUID().slice(0, 6)}.tmp`;
        fs.writeFileSync(tmpReport, `${JSON.stringify(result, null, 2)}\n`, { mode: 0o600 });
        fs.renameSync(tmpReport, reportPath);
      } catch { warn('report'); }
    }
    if (result?.referenceScanPending && !shuttingDown && !lifecycleContinuationTimer) {
      lifecycleContinuationTimer = setTimeout(() => {
        lifecycleContinuationTimer = null;
        void runHostLifecycleMaintenanceOnce({ referencesOnly: true });
      }, 10_000);
      lifecycleContinuationTimer.unref?.();
    }
    if (result?.warnings?.length) console.error(`[lifecycle-maintenance] ${result.warnings.join('; ')}`);
    if (result?.deferred?.length) console.error(`[lifecycle-maintenance] deferred: ${result.deferred.join('; ')}`);
    return result;
  } catch (error) {
    console.error(`[lifecycle-maintenance] failed: ${error?.message || error}`);
    return null;
  } finally { hostLifecycleInFlight = null; }
}

async function sandboxSessionsApi(req, res, url) {
  if (!requireAuth(req, res)) return;
  if (rejectConversationCollectionScope(url, res)) return;
  if (req.method === 'GET') {
    return json(res, 200, { sessions: sandboxSessions.snapshot(), idleMs: sandboxSessions.idleMs });
  }
  if (req.method !== 'POST') return json(res, 405, { error: 'METHOD_NOT_ALLOWED' });
  if (!requireOrigin(req, res)) return;
  const body = jsonObjectBody(await readJson(req, config.bodyLimit));
  const action = String(body.action || 'create').trim().toLowerCase();

  if (action === 'sweep') {
    if (!controlState.webWriteEnabled || config.accessProfile === 'read') return rejectWebWrite(res, 'sandbox-sessions:sweep');
    const results = await sweepSandboxSessions();
    return json(res, 200, { ok: true, results });
  }

  if (action === 'enroll') {
    if (!controlState.webWriteEnabled || config.accessProfile === 'read') return rejectWebWrite(res, 'sandbox-sessions:enroll');
    const tid = String(body.threadId || '').trim();
    if (!tid) return json(res, 400, { error: 'MISSING_THREAD_ID', message: 'Missing threadId.' });
    const mode = body.mode === 'ephemeral' ? 'ephemeral' : 'cycle';
    const neutralRec = neutralThreadsFor(config.stateDir).get(tid);
    let infoThread = neutralRec ? neutralThreadsFor(config.stateDir).toWireThread(neutralRec) : null;
    if (!infoThread && codexAvailable) {
      try {
        const readRes = await codex.request('thread/read', { threadId: tid, includeTurns: false }, config.rpcTimeoutMs);
        infoThread = readRes?.thread || readRes || null;
      } catch { /* fallback to ledger/body */ }
    }
    const ledger = await externalBridge.readLedger(tid, config.stateDir, { readonly: true }).catch(() => null);
    const cwd = String(body.cwd || infoThread?.cwd || ledger?.cwd || config.workspace);
    const cycleTitle = mode === 'cycle'
      ? String(body.title || infoThread?.name || ledger?.threadName || infoThread?.title || tid).trim()
      : null;
    const now = Date.now();
    const lastActiveAt = Number.isFinite(Number(body.lastActiveAt)) && Number(body.lastActiveAt) > 0
      ? Math.round(Number(body.lastActiveAt))
      : now;
    const resolvedEnrollCwd = path.resolve(cwd);
    const isManagedSandboxDir = path.basename(path.dirname(resolvedEnrollCwd)) === '.sandbox'
      && /^sandbox-[A-Za-z0-9_-]+$/.test(path.basename(resolvedEnrollCwd));
    const entry = sandboxSessions.register(tid, {
      ...(sandboxSessions.get(tid) || {}),
      mode,
      cwd,
      sandboxDir: isManagedSandboxDir ? resolvedEnrollCwd : null,
      cycleTitle,
      createdAt: Number(body.createdAt) > 0 ? Math.round(Number(body.createdAt)) : lastActiveAt,
      lastActiveAt,
    });
    const sweepResults = body.sweepNow === true ? await sweepSandboxSessions() : null;
    return json(res, 200, {
      ok: true,
      session: entry,
      ...(sweepResults ? { sweepResults } : {}),
    });
  }

  if (action !== 'create') {
    return json(res, 400, { error: 'INVALID_SANDBOX_ACTION', message: `Unsupported sandbox action: ${action}` });
  }
  if (!methodAllowed('thread/start')) {
    if (!controlState.webWriteEnabled) return rejectWebWrite(res, 'thread/start');
    return json(res, 403, { error: 'METHOD_BLOCKED_BY_ACCESS_PROFILE', method: 'thread/start', profile: config.accessProfile });
  }
  const descriptor = registry.getRequest('thread/start');
  if (!descriptor) return json(res, 503, { error: 'OFFICIAL_THREAD_START_UNAVAILABLE' });
  const requested = jsonObjectParams('thread/start', body.params);
  const sandboxParams = managedParams('thread/start', { ...requested, __cwebSandbox: true });
  const allocated = await conversations.createSandboxDirectory();
  const disconnect = requestDisconnectSignal(req, res);
  try {
    sandboxParams.cwd = allocated.path;
    const result = await requestOfficial('thread/start', sandboxParams, disconnect.signal);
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
      throw Object.assign(new Error('官方 thread/start 返回了未分配的沙箱目录。'), {
        code: 'CONVERSATION_CWD_MISMATCH', status: 502,
      });
    }
    const newTid = String(result.thread.id || result.id || '').trim();
    if (!newTid) {
      throw Object.assign(new Error('官方 thread/start 返回缺少 thread.id。'), {
        code: 'OFFICIAL_THREAD_START_INVALID', status: 502,
      });
    }
    const now = Date.now();
    sandboxSessions.register(newTid, {
      mode: 'ephemeral',
      sandboxDir: allocated.path,
      cwd: allocated.path,
      createdAt: now,
      lastActiveAt: now,
    });
    const decoratedResult = {
      ...result,
      thread: applySavedThreadModel(result.thread),
    };
    return json(res, 200, { result: decoratedResult });
  } catch (error) {
    if (definiteConversationRejection(error) || error?.code === 'OFFICIAL_THREAD_START_INVALID' || error?.code === 'CONVERSATION_CWD_MISMATCH') {
      try { await conversations.removeSandboxDirectory(allocated.path); }
      catch (cleanupError) { console.error(`Sandbox directory cleanup failed: ${cleanupError.message}`); }
    }
    throw error;
  } finally {
    disconnect.cleanup();
  }
}

async function threadRolloverApi(req, res, url) {
  if (!requireAuth(req, res)) return;
  const activeScope = collectionContext.getStore();
  const activeCollection = activeScope?.collection || null;
  const inCollection = Boolean(activeCollection);
  const activeStateDir = config.stateDir;
  const targetCodexHomes = !inCollection
    ? [hostCodexHome()]
    : (activeCollection?.path ? [path.join(activeCollection.path, 'home', '.codex')] : []);
  const targetGeminiHomes = [...new Set([
    externalBridge.getGeminiHome(),
    inCollection && activeCollection?.path ? path.join(activeCollection.path, 'home', '.gemini') : '',
  ].filter(Boolean))];
  const targetDshHomes = [...new Set([
    externalBridge.getDshHome(),
    inCollection && activeCollection?.path ? path.join(activeCollection.path, 'home', '.dsh') : '',
    inCollection && activeCollection?.path ? path.join(activeCollection.path, 'home', '.deepseek') : '',
  ].filter(Boolean))];

  if (req.method === 'GET') {
    const tid = String(url.searchParams.get('threadId') || '').trim();
    if (!tid) return json(res, 400, { error: 'MISSING_THREAD_ID', message: 'Missing threadId.' });
    const ledger = await externalBridge.readLedger(tid, activeStateDir, { readonly: true });
    const footprint = measureThreadFootprint({
      threadId: tid,
      codexThreadId: neutralThreadsFor(activeStateDir).resolveCodexThreadId(tid),
      stateDir: activeStateDir,
      ledger,
      codexHomes: targetCodexHomes,
      geminiHomes: targetGeminiHomes,
      dshHomes: targetDshHomes,
      coldArchive: externalBridge.getColdArchive(activeStateDir),
      recommendBytes: Number(process.env.CWEB_ROLLOVER_RECOMMEND_BYTES) || DEFAULT_ROLLOVER_RECOMMEND_BYTES,
    });
    let rolloverLink = null;
    try { rolloverLink = rolloverLinkStore(activeStateDir).get(tid); } catch { /* ignore */ }
    const isSandbox = !inCollection && sandboxSessions.has(tid);
    return json(res, 200, { ok: true, footprint, rolloverLink, isSandbox });
  }

  if (req.method !== 'POST') return json(res, 405, { error: 'METHOD_NOT_ALLOWED' });
  if (!requireOrigin(req, res)) return;
  if (!controlState.webWriteEnabled || config.accessProfile === 'read') return rejectWebWrite(res, 'thread-rollover');

  const body = jsonObjectBody(await readJson(req, config.bodyLimit));
  const tid = String(body.threadId || '').trim();
  if (!tid) return json(res, 400, { error: 'MISSING_THREAD_ID', message: 'Missing threadId.' });
  const neutralStore = neutralThreadsFor(activeStateDir);
  const neutralRec = neutralStore.get(tid);
  const threadCodex = resolveCodexClientForThread(tid, activeStateDir);
  if (threadCodex && !threadCodex.isReady()) return json(res, 503, { error: 'CODEX_NOT_READY', message: 'Codex App Server is not ready.' });
  if (!threadCodex && (!neutralRec || neutralRec.codexThreadId)) {
    return json(res, 503, { error: 'CODEX_ENGINE_DISABLED', message: '当前无法读取此会话的 Codex 历史，原会话已保留。请在 Codex 恢复后重试。' });
  }
  if (!inCollection && sandboxSessions.has(tid)) {
    return json(res, 400, { error: 'SANDBOX_USE_DAILY_CYCLE', message: '日清沙箱会话已具备自动轮换机制，无需手动续聊轮换。' });
  }
  const sourceIds = [...new Set([tid, threadCodex?.nativeThreadId].filter(Boolean))];
  const lockKeys = sourceIds.map(id => activeStateDir + ':' + id);
  const sourceOwner = await resolveCollectionForThread(tid);
  if (sourceOwner && collections.operations.has(sourceOwner.id)) throw scopeError('COLLECTION_BUSY', '集合操作进行中。', 409);
  if (lockKeys.some(key => threadRolloverInFlight.has(key)) || sandboxFinalizing.has(tid)) {
    return json(res, 409, { error: 'ROLLOVER_IN_PROGRESS', message: '当前会话正在轮换中，请稍候。' });
  }

  for (const key of lockKeys) threadRolloverInFlight.add(key);
  try {
    const sourceBusy = () => sourceIds.some(id => isThreadBusyInCurrentScope(id)
      || officialInputInFlight.has(scheduleThreadKey(id)) || scheduleThreadReservations.has(scheduleThreadKey(id))
      || queueDispatchInFlight.has(externalBridge.runKey(id, activeStateDir)) || earlyCompactionController().isCompacting(id));
    if (sourceBusy()) {
      return json(res, 409, { error: 'THREAD_ACTIVE', message: '当前会话正在运行，请等待本轮完成后再执行无损续聊轮换。' });
    }
    const nativeThread = threadCodex
      ? await readSandboxNativeContext(threadCodex, tid)
      : { id: tid, name: neutralRec?.name || null, cwd: neutralRec?.cwd || config.workspace, model: neutralRec?.model || '', reasoningEffort: neutralRec?.reasoningEffort || '', archived: Boolean(neutralRec?.archived), status: { type: 'idle' }, turns: [] };
    if (threadCodex && nativeThread.id !== (threadCodex.nativeThreadId || tid)) {
      return json(res, 503, { error: 'EXTERNAL_CONTEXT_UNAVAILABLE', message: '原生会话标识不一致，已停止轮换。' });
    }
    if (['active', 'running', 'inprogress', 'working', 'progress'].includes(officialStatusKey(nativeThread?.status))) {
      return json(res, 409, { error: 'THREAD_ACTIVE', message: '当前会话正在运行，请等待本轮完成后再执行无损续聊轮换。' });
    }
    if (nativeThread?.archived) {
      return json(res, 409, { error: 'THREAD_ARCHIVED', message: '已归档会话请先取消归档再执行无损续聊轮换。' });
    }

    const ledger = await externalBridge.readLedger(tid, activeStateDir, { readonly: true });
    if (Array.isArray(ledger.queuedPrompts) && ledger.queuedPrompts.length > 0) {
      return json(res, 409, { error: 'THREAD_HAS_QUEUED_PROMPTS', message: '当前会话还有排队中的消息，请先处理完队列后再执行轮换。' });
    }
    ledger.externalTurns = readRolloverExternalTurns(externalBridge.getColdArchive(activeStateDir), tid, ledger);

    const beforeFootprint = measureThreadFootprint({
      threadId: tid,
      codexThreadId: neutralRec?.codexThreadId || null,
      stateDir: activeStateDir,
      ledger,
      codexHomes: targetCodexHomes,
      geminiHomes: targetGeminiHomes,
      dshHomes: targetDshHomes,
      coldArchive: externalBridge.getColdArchive(activeStateDir),
    });

    const turnTs = (t) => {
      const raw = Number(t?.startedAt || t?.createdAt || t?.completedAt || 0);
      return raw > 1e12 ? raw / 1000 : raw;
    };
    const combinedTurns = [...(nativeThread?.turns || []), ...(ledger.externalTurns || [])].sort((a, b) => {
      const ta = turnTs(a);
      const tb = turnTs(b);
      return ta > 0 && tb > 0 ? ta - tb : 0;
    });

    const recent = combinedTurns.filter(t => !t.isAuthFlowTurn && !t.isLocalOnly).slice(-6);
    const recovered = await readRolloverTurns(threadCodex, tid, nativeThread.turns, new Set(recent));
    // A second native client can still write while we page through history.
    // Reject a changed snapshot before committing an immutable archive.
    if (threadCodex) {
      const result = await threadCodex.request('thread/read', { threadId: tid, includeTurns: false });
      const current = result?.thread || result;
      if (current?.id !== nativeThread.id || current.updatedAt !== nativeThread.updatedAt || current.archived
        || ['active', 'running', 'inprogress', 'working', 'progress'].includes(officialStatusKey(current.status))) {
        return json(res, 409, { error: 'THREAD_CHANGED', message: '读取历史时原会话已变化，请稍后重新轮换。' });
      }
    }
    if ((await externalBridge.getQueuedPrompts(tid, activeStateDir)).length || sourceBusy()) {
      return json(res, 409, { error: 'THREAD_ACTIVE', message: '会话已收到新任务，本次轮换已停止。' });
    }
    const withDetails = turn => recovered.get(turn) || turn;
    const carryoverTurns = recent.map(withDetails);
    const roLinks = rolloverLinkStore(activeStateDir);
    const existingHistoryKey = roLinks.historyKey(tid) || tid;
    const archive = combinedTurns.length
      ? rolloverHistoryStore(activeStateDir).save(existingHistoryKey, tid, combinedTurns.map(withDetails))
      : { groupId: existingHistoryKey, turns: 0 };

    const carryoverSummary = buildRolloverCarryoverSummary({
      existingSummary: ledger.compactedSummary || '',
      turns: carryoverTurns,
    });

    const cwd = String(nativeThread?.cwd || ledger.cwd || config.workspace);
    const title = String(nativeThread?.name || ledger.threadName || '').trim() || '续聊会话';
    const saved = modelSettings.get().threads?.[tid] || {};
    const model = String(saved.model || ledger.lastModel || nativeThread?.model || '').trim();
    const effort = String(saved.effort || ledger.lastEffort || nativeThread?.reasoningEffort || '').trim();
    const pinned = Boolean(saved.pinned);

    const started = await sendOfficialWithContextPolicy('thread/start', managedParams('thread/start', {
      cwd,
      ...(model ? { model } : {}),
    }));
    const newThreadId = String(started?.thread?.id || started?.id || '').trim();
    if (!newThreadId) throw new Error('Official replacement thread missing');
    // Cwd is not ownership. Preserve explicit moves across a rollover.
    const inferred = collections.findForThread(newThreadId, cwd);
    if (inferred && inferred.id !== sourceOwner?.id) await collections.detachThread(newThreadId, { collectionId: inferred.id });
    if (sourceOwner) await collections.attachThread(sourceOwner.id, newThreadId);
    if (sourceOwner || inferred) neutralStore.update(newThreadId, { collectionId: sourceOwner?.id || null });

    await sendOfficialWithContextPolicy('thread/name/set', { threadId: newThreadId, name: title }).catch(() => {});
    rememberScopeThreadName(newThreadId, title);
    try {
      modelSettings.update({
        threadId: newThreadId,
        ...(model ? { model } : {}),
        ...(effort ? { effort } : {}),
        pinned,
      });
    } catch { /* ignore */ }
    if (isExternalModel(model)) {
      await externalBridge.setExternalThreadModel(newThreadId, model, effort || null, activeStateDir);
    }
    await externalBridge.updateLedger(newThreadId, activeStateDir, (nextLedger) => {
      nextLedger.threadName = title;
      nextLedger.cwd = cwd;
      if (model && isExternalModel(model)) nextLedger.lastModel = model;
      if (effort) nextLedger.lastEffort = effort;
      if (carryoverSummary) {
        nextLedger.compactedSummary = carryoverSummary;
        nextLedger.compactedAtTurnCount = 0;
        nextLedger.agySeededWithCompactSummary = false;
        nextLedger.dshSeededWithCompactSummary = false;
        nextLedger.pendingCodexCompactSummary = carryoverSummary;
      }
      return true;
    });

    if (archive.turns > 0 || roLinks.get(tid)) {
      roLinks.link(newThreadId, { oldThreadId: tid, historyKey: archive.groupId });
    }

    if (threadCodex) {
      await threadCodex.request('thread/delete', { threadId: tid }, config.rpcTimeoutMs).catch((error) => {
        if (!isMissingRolloutError(error)) throw error;
      });
    }
    if (neutralRec) neutralStore.remove(tid);
    const ledgerDel = await externalBridge.deleteLedger(tid, activeStateDir, activeScope);
    await purgeThreadArtifacts({
      threadId: tid,
      extraThreadIds: neutralRec?.codexThreadId ? [neutralRec.codexThreadId] : [],
      cwd,
      sandboxDir: null,
      attachmentPaths: ledgerDel?.attachmentPaths || [],
      codexHomes: targetCodexHomes,
      historyAssetsStore: historyAssets(),
      submittedInputsStore: submittedInputs(),
      conversationsStore: null,
    });
    await externalBridge.finishLedgerDeletion(tid, activeStateDir);
    await collections.detachThread(tid, { deleted: true });
    if (sourceOwner) pushEvent('collectionsChanged', { action: 'threadReplaced', id: sourceOwner.id, threadId: newThreadId });
    scopeState().tokenUsageByThread?.delete(tid);
    scopeState().threadNames?.delete(tid);
    nativeCollaborationModeMap().delete(tid);
    try { modelSettings.update({ threadId: tid, model: null, pinned: false }); } catch { /* ignore */ }

    const thread = applySavedThreadModel({ id: newThreadId, cwd, name: title, model, status: { type: 'idle' }, turns: [] });
    pushEvent('threadRolledOver', {
      oldThreadId: tid,
      newThreadId,
      thread,
      archivedTurns: archive.turns,
      freedBytes: beforeFootprint.totalBytes,
    });
    return json(res, 200, {
      ok: true,
      oldThreadId: tid,
      newThreadId,
      thread,
      archivedTurns: archive.turns,
      freedBytes: beforeFootprint.totalBytes,
      carryoverChars: carryoverSummary.length,
    });
  } finally {
    for (const key of lockKeys) threadRolloverInFlight.delete(key);
  }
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
  // A sleeping browser can receive a push after its login cookie expires.
  // This write-only receipt uses an event/device-scoped MAC from the encrypted
  // payload; it cannot subscribe, read history, or acknowledge another device.
  if (pathname === '/api/push/receipt' && req.method === 'POST') {
    if (!requireOrigin(req,res)) return;
    if (!taskNotifications) return json(res,503,{error:'PUSH_UNAVAILABLE'});
    const body=jsonObjectBody(await readJson(req,2048));
    const ok=taskNotifications.store.receipt(body);
    return json(res,ok?200:403,{ok});
  }
  if (!requireAuth(req, res)) return;

  if (pathname.startsWith('/api/push/')) {
    if (!taskNotifications) return json(res,503,{error:'PUSH_UNAVAILABLE'});
    const store = taskNotifications.store;
    if (req.method === 'GET' && pathname === '/api/push/config') {
      const id=url.searchParams.get('device')||'';
      return json(res,200,{publicKey:store.keys().publicKey,enabled:Boolean(store.device(id)),lastTest:store.lastTest(id)});
    }
    if (req.method === 'GET' && pathname === '/api/push/stream') return json(res,200,store.stream(url.searchParams.get('after'),url.searchParams.get('since')));
    if (req.method === 'GET' && pathname === '/api/push/events') {
      const id=url.searchParams.get('device')||'';
      if (!store.device(id)) return json(res,404,{error:'PUSH_DEVICE_NOT_FOUND'});
      const send = event => { if (!res.write(`data: ${JSON.stringify(event)}\n\n`)) res.destroy(); };
      const stop = taskNotifications.listen(send);
      res.writeHead(200,secureHeaders({'Content-Type':'text/event-stream; charset=utf-8','Cache-Control':'no-cache, no-transform','X-Accel-Buffering':'no'}));
      res.flushHeaders();
      const heartbeat=setInterval(()=>{if(!res.write(': heartbeat\n\n'))res.destroy();},25_000);heartbeat.unref?.();
      res.once('close',()=>{clearInterval(heartbeat);stop();});
      for (const event of store.pendingCandidates(id)) send(event);
      return;
    }
    if (!requireOrigin(req,res)) return;
    const body=jsonObjectBody(await readJson(req,12*1024));
    if (req.method==='POST' && pathname==='/api/push/subscription') return json(res,200,{id:store.subscribe(body.subscription)});
    if (req.method==='DELETE' && pathname==='/api/push/subscription') {store.remove(body.id);return json(res,200,{ok:true});}
    if (req.method==='POST' && pathname==='/api/push/ack') return json(res,200,{ok:store.acknowledge(String(body.event||''),String(body.device||''))});
    if (req.method==='POST' && pathname==='/api/push/test') {const event=store.test(body.id);void taskNotifications.tick();return json(res,202,{ok:true,event:event.id});}
    return json(res,405,{error:'METHOD_NOT_ALLOWED'});
  }

  if (pathname.startsWith('/api/conversation-files/')) {
    return conversationFiles.serve(req, res, pathname.slice('/api/conversation-files/'.length),
      conversationFileScope(), url.searchParams.get('download') === '1');
  }
  if (pathname.startsWith('/api/history-assets/') && req.method === 'GET') {
    const asset = await historyAssets().read(pathname.slice('/api/history-assets/'.length));
    if (!asset) return json(res, 404, { error: 'HISTORY_ASSET_NOT_FOUND' });
    res.writeHead(200, secureHeaders({ 'Content-Type': asset.mime,
      'Cache-Control': 'private, max-age=86400', 'Content-Length': asset.bytes.length }));
    return res.end(asset.bytes);
  }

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

  if (pathname === '/api/model-settings' || pathname === '/api/thread-pin') {
    const defaultScopeKey = modelScopeKey(url.searchParams.get('collection'));
    if (req.method === 'GET' && pathname === '/api/model-settings') {
      const store = modelSettings.get();
      return json(res, 200, {
        scopeKey: defaultScopeKey,
        settings: store.scopes[defaultScopeKey] || null,
        scopes: store.scopes,
        threads: store.threads,
      });
    }
    if (req.method !== 'PUT' && req.method !== 'POST') return json(res, 405, { error: 'METHOD_NOT_ALLOWED' });
    if (!requireOrigin(req, res)) return;
    if (!controlState.webWriteEnabled || config.accessProfile === 'read') return rejectWebWrite(res, 'model-settings');
    const body = jsonObjectBody(await readJson(req, 32 * 1024));
    const isPinRequest = pathname === '/api/thread-pin' || (body.pinned !== undefined && body.model === undefined);
    const scopeKey = isPinRequest || body.scopeKey === null
      ? ''
      : (typeof body.scopeKey === 'string' && body.scopeKey.trim() ? body.scopeKey.trim() : defaultScopeKey);
    const threadId = typeof body.threadId === 'string' && body.threadId.trim() ? body.threadId.trim() : '';
    const updated = isPinRequest
      ? modelSettings.setPinned(threadId, Boolean(body.pinned))
      : modelSettings.update({
          scopeKey,
          threadId,
          ...(body.model !== undefined ? { model: body.model === null ? null : String(body.model || '') } : {}),
          effort: typeof body.effort === 'string' ? body.effort : '',
          ...(body.pinned !== undefined ? { pinned: Boolean(body.pinned) } : {}),
        });
    if (!isPinRequest && updated.threadId && updated.settings?.model && externalBridge) {
      const targetModel = String(updated.settings.model || '').trim();
      const targetEffort = externalBridge.resolveCustomReasoningEffort(targetModel, updated.settings.effort || '') || '';
      const existingLedger = await externalBridge.readLedger(updated.threadId, config.stateDir, { readonly: true }).catch(() => null);
      const hadExternalPlan = String(existingLedger?.externalCollaborationMode?.mode || '').trim().toLowerCase() === 'plan';
      const hadNativePlan = nativeCollaborationModeMap().get(updated.threadId)?.mode === 'plan';
      const hadPlanMode = hadExternalPlan || hadNativePlan;
      if (isExternalModel(targetModel)) {
        const keepPlan = hadPlanMode && !isCompanionModel(targetModel);
        await externalBridge.setExternalThreadModel(
          updated.threadId,
          targetModel,
          targetEffort || null,
          config.stateDir,
          { preservePlanMode: keepPlan },
        ).catch(() => {});
        nativeCollaborationModeMap().delete(updated.threadId);
        if (hadNativePlan && !keepPlan && registry.getRequest('thread/settings/update')?.paramsSchema?.properties?.collaborationMode) {
          const resolvedPlanTid = neutralThreadsFor(config.stateDir).resolveCodexThreadId(updated.threadId);
          void requestLoadedThread(
            collectionContext.getStore()?.client || defaultCodex,
            'thread/settings/update',
            { threadId: resolvedPlanTid || updated.threadId, collaborationMode: null },
            {
              nativeThreadId: resolvedPlanTid || updated.threadId,
              resumeDescriptor: registry.getRequest('thread/resume'),
              timeoutMs: config.rpcTimeoutMs,
            },
          ).catch(() => {});
        }
        if (hadPlanMode && !keepPlan) {
          const defaultCollab = { mode: 'default', settings: { model: targetModel, reasoning_effort: targetEffort || null, developer_instructions: null } };
          pushEvent('notification', {
            method: 'thread/settings/updated',
            params: {
              threadId: updated.threadId,
              collaborationMode: defaultCollab,
              threadSettings: { model: targetModel, ...(targetEffort ? { effort: targetEffort } : {}), collaborationMode: defaultCollab },
            },
          });
        }
      } else {
        if (existingLedger?.lastModel || existingLedger?.externalCollaborationMode) {
          await externalBridge.setExternalThreadModel(
            updated.threadId,
            null,
            null,
            config.stateDir,
            { preservePlanMode: false },
          ).catch(() => {});
        }
        if (hadPlanMode) {
          recordNativeCollaborationMode(updated.threadId, {
            mode: 'plan',
            settings: {
              model: targetModel,
              reasoning_effort: targetEffort || null,
              developer_instructions: null,
            },
          });
        }
      }
    }
    pushEvent('modelSettingsChanged', {
      scopeKey: updated.scopeKey,
      threadId: updated.threadId,
      ...(isPinRequest ? { pinned: Boolean(body.pinned), pinnedAt: updated.settings?.pinnedAt || null } : {}),
      settings: updated.settings,
      scopes: updated.scopes,
      threads: updated.threads,
    });
    return json(res, 200, updated);
  }

  if (pathname === '/api/external-queue/recover' && req.method === 'POST') {
    if (!requireOrigin(req, res)) return;
    if (!controlState.webWriteEnabled || config.accessProfile === 'read') return rejectWebWrite(res, 'external-queue');
    const body = jsonObjectBody(await readJson(req, 4096));
    const threadId = String(body.threadId || '').trim();
    const clientId = String(body.clientUserMessageId || '').trim();
    if (!threadId || !clientId || clientId.length > 200) return json(res, 400, { error: 'INVALID_QUEUE_PARAMS' });
    await guardCollectionRequest('turn/start', { threadId });
    assertSandboxWritable(threadId);
    return json(res, 200, await externalBridge.recoverUnconfirmedQueueDraft(threadId, clientId, config.stateDir));
  }
  if (pathname === '/api/external-queue') {
    if (req.method === 'GET') {
      const threadId = String(url.searchParams.get('threadId') || '').trim();
      if (!threadId) return json(res, 400, { error: 'MISSING_THREAD_ID', message: 'Missing threadId parameter.' });
      await guardCollectionRequest('thread/read', { threadId });
      const queue = await externalBridge.getQueuedPrompts(threadId, config.stateDir);
      const clientId = String(url.searchParams.get('clientUserMessageId') || '').trim();
      const delivery = clientId ? await externalBridge.getQueueDelivery(threadId, clientId, config.stateDir) : null;
      return json(res, 200, { threadId, queue, ...(clientId ? { delivery } : {}) });
    }
    if (req.method === 'POST') {
      if (!requireOrigin(req, res)) return;
      if (!methodAllowed('turn/start')) {
        if (!controlState.webWriteEnabled) return rejectWebWrite(res, 'turn/start');
        return json(res, 403, { error: 'METHOD_BLOCKED_BY_ACCESS_PROFILE', method: 'turn/start', profile: config.accessProfile });
      }
      const body = jsonObjectBody(await readJson(req, config.bodyLimit));
      const threadId = String(body.threadId || '').trim();
      if (!threadId) return json(res, 400, { error: 'MISSING_THREAD_ID', message: 'Missing threadId.' });
      await guardCollectionRequest('turn/start', { threadId });
      assertSandboxWritable(threadId);
      if (!collectionContext.getStore()?.collection) sandboxSessions.touch(threadId);
      if (String(body.action || '') === 'dispatch') {
        const itemId = String(body.id || '').trim();
        const activeScope = collectionContext.getStore();
        const outcome = activeScope
          ? await collectionContext.run(activeScope, () => dispatchQueuedPromptNow(threadId, itemId))
          : await dispatchQueuedPromptNow(threadId, itemId);
        return json(res, 200, {
          ok: Boolean(outcome.dispatched),
          threadId,
          dispatched: Boolean(outcome.dispatched),
          steered: Boolean(outcome.steered),
          pending: Boolean(outcome.pending),
          turnId: outcome.turnId || null,
          queue: outcome.queue,
        });
      }
      const { entry, queue, delivery } = await externalBridge.enqueuePrompt(threadId, body, config.stateDir);
      pushEvent('externalQueueChanged', { threadId, queue, reason: delivery ? 'dispatched' : 'enqueued', entry,
        ...(delivery ? { dispatchedId: delivery.id, clientUserMessageId: delivery.clientUserMessageId, steered: delivery.steered, turnId: delivery.turnId } : {}) });
      if (!delivery && !isThreadBusyInCurrentScope(threadId)) {
        const activeScope = collectionContext.getStore();
        setImmediate(() => {
          if (activeScope) collectionContext.run(activeScope, () => { void settleThreadPromptQueue(threadId, 'completed', { automatic: true }); });
          else void settleThreadPromptQueue(threadId, 'completed', { automatic: true });
        });
      }
      return json(res, 200, { ok: true, threadId, entry, queue, ...(delivery ? { delivery } : {}) });
    }
    if (req.method === 'DELETE') {
      if (!requireOrigin(req, res)) return;
      if (!controlState.webWriteEnabled || config.accessProfile === 'read') return rejectWebWrite(res, 'external-queue');
      let body = {};
      if (Number(req.headers['content-length'] || 0) > 0) {
        body = jsonObjectBody(await readJson(req, 32 * 1024));
      }
      const threadId = String(url.searchParams.get('threadId') || body.threadId || '').trim();
      const itemId = String(url.searchParams.get('id') || body.id || '').trim();
      if (!threadId) return json(res, 400, { error: 'MISSING_THREAD_ID', message: 'Missing threadId.' });
      await guardCollectionRequest('turn/start', { threadId });
      const { removed, queue } = await externalBridge.removeQueuedPrompt(threadId, itemId, config.stateDir);
      pushEvent('externalQueueChanged', { threadId, queue, reason: 'cancelled' });
      return json(res, 200, { ok: true, threadId, removed, queue });
    }
    return json(res, 405, { error: 'METHOD_NOT_ALLOWED' });
  }

  if (pathname === '/api/external-auth') {
    const readCodexAccount = async () => engineRegistry.get('codex').readAuth();
    if (req.method === 'GET') {
      const forceRefresh = url.searchParams.get('refresh') === '1';
      const [codexAuth, platformUsage, platformCapabilities, externalModels] = await Promise.all([
        readCodexAccount(),
        externalBridge.getPlatformUsageSummary(config.stateDir, { force: forceRefresh }),
        externalBridge.getPlatformCapabilities({ codexHome: hostConfig.codexHome, workspace: config.workspace, force: forceRefresh }),
        externalBridge.listModelsAsync ? externalBridge.listModelsAsync() : Promise.resolve(externalBridge.listModels()),
      ]);
      const extStatus = externalBridge.getExternalAuthStatus();
      const platform = engineRegistry.platformHealth();
      return json(res, 200, {
        codex: codexAuth,
        ...extStatus,
        engines: platform.engines,
        platform,
        models: externalModels,
        usage: platformUsage,
        capabilities: platformCapabilities,
      });
    }
    if (req.method !== 'POST') return json(res, 405, { error: 'METHOD_NOT_ALLOWED' });
    if (!requireOrigin(req, res)) return;
    if (!controlState.webWriteEnabled || config.accessProfile === 'read') return rejectWebWrite(res, 'external-auth');
    const body = jsonObjectBody(await readJson(req, 32 * 1024));
    const action = String(body.action || '').trim();
    const dispatched = await engineRegistry.dispatchAuthAction(action, body, { workspace: config.workspace });
    if (!dispatched.handled) {
      return json(res, 400, { error: 'INVALID_EXTERNAL_AUTH_ACTION', message: `未知的认证操作: ${action}` });
    }
    const actionResult = dispatched.result || {};
    if (actionResult.ok === false && actionResult.status === 400 && actionResult.code) {
      return json(res, 400, { error: actionResult.code, message: actionResult.error });
    }
    const [codexAuth, platformUsage, platformCapabilities, externalModels] = await Promise.all([
      readCodexAccount(),
      externalBridge.getPlatformUsageSummary(config.stateDir),
      externalBridge.getPlatformCapabilities({ codexHome: hostConfig.codexHome, workspace: config.workspace }),
      externalBridge.listModelsAsync ? externalBridge.listModelsAsync() : Promise.resolve(externalBridge.listModels()),
    ]);
    const extStatus = externalBridge.getExternalAuthStatus();
    const platform = engineRegistry.platformHealth();
    return json(res, 200, {
      ok: actionResult.ok !== false,
      action,
      result: actionResult,
      codex: codexAuth,
      ...extStatus,
      engines: platform.engines,
      platform,
      models: externalModels,
      usage: platformUsage,
      capabilities: platformCapabilities,
    });
  }

  if (pathname === '/api/custom-providers') {
    res.setHeader('Cache-Control', 'no-store');
    const store = externalBridge.customProviders;
    const snapshot = (extra = {}) => ({
      ...extra,
      ...externalBridge.getExternalAuthStatus().custom,
      presets: store.presets(),
      customFormats: [...CUSTOM_API_FORMATS],
    });
    if (req.method === 'GET') {
      if (store.get('colab')) await store.refreshColab();
      if (url.searchParams.has('model')) {
        return json(res, 200, store.modelMetadata(url.searchParams.get('id'), url.searchParams.get('model')));
      }
      return json(res, 200, snapshot());
    }
    if (req.method !== 'POST') return json(res, 405, { error: 'METHOD_NOT_ALLOWED' });
    if (!requireOrigin(req, res)) return;
    if (!controlState.webWriteEnabled || config.accessProfile === 'read') return rejectWebWrite(res, 'custom-providers');
    const body = jsonObjectBody(await readJson(req, 512 * 1024));
    const action = String(body.action || '').trim();
    const providerId = String(body.id || body.provider?.id || '').trim().toLowerCase();
    try {
      if (action === 'save') {
        const { id, preset, name, apiKey, baseUrl, apiFormat, defaultEfforts, enabled, modelIds } = body.provider || {};
        const input = Object.fromEntries(Object.entries({ id, preset, name, apiKey, baseUrl, apiFormat, defaultEfforts, enabled, modelIds })
          .filter(([, v]) => v !== undefined));
        await store.save(input, { discover: true, create: body.create === true });
        try { syncMemoryBridgePrimaryKey({ customProviders: store }); } catch { /* best-effort key sync */ }
      } else if (action === 'discover') {
        await store.discover(providerId);
      } else if (action === 'models') {
        await store.updateModels(providerId, body.models);
      } else if (action === 'delete') {
        await store.remove(providerId);
      } else {
        return json(res, 400, { error: 'INVALID_CUSTOM_PROVIDER_ACTION', message: `未知操作: ${action}` });
      }
    } catch (error) {
      return json(res, error.status || 500, { error: error.code || 'CUSTOM_PROVIDER_ERROR', message: error.message });
    }
    return json(res, 200, snapshot({ ok: true, action }));
  }

  if (pathname === '/api/memorybridge-routing') {
    if (!memoryRoutingEnabled()) return json(res, 404, { error: 'MEMORY_ROUTING_NOT_CONFIGURED' });
    res.setHeader('Cache-Control', 'no-store');
    const store = externalBridge.customProviders;
    const routingOpts = {
      customProviders: store,
    };
    if (req.method === 'GET') {
      try {
        return json(res, 200, await getMemoryBridgeRoutingSnapshot(routingOpts));
      } catch (error) {
        return json(res, error.status || 500, { ok: false, error: error.code || 'MEMORYBRIDGE_ROUTING_ERROR', message: error.message });
      }
    }
    if (req.method !== 'POST') return json(res, 405, { error: 'METHOD_NOT_ALLOWED' });
    if (!requireOrigin(req, res)) return;
    const body = jsonObjectBody(await readJson(req, 64 * 1024));
    const action = String(body.action || '').trim();
    try {
      if (action === 'test') {
        const result = await testMemoryBridgeRoute({
          dailyPrimary: body.dailyPrimary,
          fallbackModel: body.fallbackModel,
          customProviders: store,
        });
        return json(res, 200, result);
      }
      if (action === 'save') {
        if (!controlState.webWriteEnabled || config.accessProfile === 'read') return rejectWebWrite(res, 'memorybridge-routing');
        saveMemoryBridgeRouting({
          ...routingOpts,
          dailyPrimary: body.dailyPrimary,
          fallbackModel: body.fallbackModel,
        });
        const snap = await getMemoryBridgeRoutingSnapshot(routingOpts);
        return json(res, 200, { ...snap, saved: true });
      }
      return json(res, 400, { ok: false, error: 'INVALID_MEMORYBRIDGE_ROUTING_ACTION', message: `未知操作: ${action}` });
    } catch (error) {
      return json(res, error.status || 500, { ok: false, error: error.code || 'MEMORYBRIDGE_ROUTING_ERROR', message: error.message });
    }
  }

  if (pathname === '/api/control' && req.method === 'GET') return json(res, 200, { control: controlSnapshot() });
  if (pathname === '/api/usage' && req.method === 'GET') {
    const forceRefresh = url.searchParams.get('refresh') === '1';
    if (!forceRefresh && rateLimits.snapshot().stale) rateLimits.ready();
    const [usage, extPlatforms, musePlatform, vercelPlatform] = await Promise.all([
      forceRefresh ? rateLimits.refresh() : Promise.resolve(rateLimits.snapshot()),
      externalBridge.getPlatformUsageSummary(config.stateDir, { force: forceRefresh }),
      museJarvisApi.getPlatformUsage({ force: false }),
      vercelMonitor.refresh({ force: forceRefresh }),
    ]);
    const platforms = {
      ...extPlatforms,
      ...(musePlatform ? { muse: musePlatform } : {}),
      ...(vercelPlatform ? { vercel: vercelPlatform } : {}),
    };
    return json(res, 200, { usage, platforms });
  }
  if (pathname === '/api/colab-usage' && req.method === 'GET') {
    if (!googleMonitor.status().configured) return json(res, 200, { configured: false });
    try {
      const r = await googleMonitor.request('/colab-monitor/status', { timeoutMs: 12_000, readinessOnly: url.searchParams.get('readiness') === '1' });
      const data = await r.json();
      if (r.ok && data) colabPushWatcher?.observeStatus(data);
      return json(res, r.status, data);
    } catch (error) {
      return json(res, Number(error.status) || 502, { success: false, error: error.message });
    }
  }
  if (pathname === '/api/colab-power' && req.method === 'POST') {
    if (!requireOrigin(req, res)) return;
    if (!controlState.webWriteEnabled || config.accessProfile === 'read') return rejectWebWrite(res, 'colab-power');
    try {
      const body = jsonObjectBody(await readJson(req, 16 * 1024));
      const action = String(body.action || '').trim().toLowerCase();
      if (!['daily', 'max', 'flash', 'muse', 'stop'].includes(action)) {
        return json(res, 400, { ok: false, error: 'INVALID_COLAB_POWER_ACTION' });
      }
      const rawGpu = String(body.gpu || '').trim().toUpperCase();
      const gpu = ['G4', 'A100', 'H100', 'L4', 'A100_STD'].includes(rawGpu) ? rawGpu : '';
      const payload = gpu ? { action, gpu } : { action };
      const r = await googleMonitor.request('/colab-monitor/power', { method: 'POST', body: JSON.stringify(payload), timeoutMs: 25_000 });
      const data = await r.json();
      if (r.ok && data?.ok) {
        colabPushWatcher?.notePowerAction(action, data);
        pushEvent('colabStatusChanged', data);
      }
      return json(res, r.status, data);
    } catch (error) {
      return json(res, Number(error.status) || 502, { ok: false, error: error.message });
    }
  }
  if (pathname === '/api/gcloud-usage' && req.method === 'GET') {
    const force = url.searchParams.get('refresh') === '1';
    const data = await gcloudMonitor.refresh({ force });
    if (!data) return json(res, 200, { configured: false, success: false });
    return json(res, 200, data);
  }
  if (pathname === '/api/deepseek-usage' && req.method === 'GET') {
    const force = url.searchParams.get('refresh') === '1';
    const data = await deepseekMonitor.refresh({ force });
    if (!data) return json(res, 200, { configured: false, success: false });
    return json(res, 200, data);
  }
  if (pathname === '/api/billing-overview' && req.method === 'GET') {
    const force = url.searchParams.get('refresh') === '1';
    if (!force && rateLimits.snapshot().stale) rateLimits.ready();
    const fetchColab = async () => {
      if (!googleMonitor.status().configured) return null;
      try {
        const r = await googleMonitor.request('/colab-monitor/status', { timeoutMs: 10_000 });
        return await r.json().catch(() => null);
      } catch (error) {
        return { success: false, stale: true, error: error.message };
      }
    };
    const [usage, extPlatforms, musePlatform, colab, gcloud, deepseek, vercel, geminiWeb] = await Promise.all([
      force ? rateLimits.refresh() : Promise.resolve(rateLimits.snapshot()),
      externalBridge.getPlatformUsageSummary(config.stateDir, { force }),
      museJarvisApi.getPlatformUsage({ force: false }),
      fetchColab(),
      gcloudMonitor.refresh({ force }),
      deepseekMonitor.refresh({ force }),
      vercelMonitor.refresh({ force }),
      typeof geminiBridgeApi?.getCachedUsage === 'function'
        ? geminiBridgeApi.getCachedUsage().catch(() => null)
        : Promise.resolve(null),
    ]);
    if (colab && typeof colab === 'object') colabPushWatcher?.observeStatus(colab);
    const platforms = {
      ...extPlatforms,
      ...(musePlatform ? { muse: musePlatform } : {}),
      ...(vercel ? { vercel } : {}),
    };
    return json(res, 200, {
      at: Date.now(),
      usage,
      platforms,
      colab,
      gcloud,
      deepseek,
      vercel,
      geminiWeb,
    });
  }
  if (pathname === '/api/control' && req.method === 'POST') {
    if (!requireOrigin(req, res)) return;
    const body = jsonObjectBody(await readJson(req, 64 * 1024));
    const next = { ...controlState };
    if (Object.hasOwn(body, 'companionAutoAllow')) {
      if (typeof body.companionAutoAllow !== 'boolean') return json(res, 400, { error: 'INVALID_REVIEW_SETTING' });
      if (!sessions.has(parseCookies(req).cweb_session) || req.headers['sec-fetch-site'] !== 'same-origin'
          || req.headers['x-oweb-review'] !== '1') return json(res, 403, { error: 'REVIEW_SESSION_REQUIRED' });
      if (body.companionAutoAllow && (!companionReviewSupported() || !controlState.webWriteEnabled
          || body.webWriteEnabled === false || hostConfig.accessProfile === 'read')) {
        return json(res, 409, { error: 'COMPANION_REVIEW_UNAVAILABLE', message: '请先启用网页写入和云端浏览器审核。' });
      }
      next.companionAutoAllow = body.companionAutoAllow;
    }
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
    return json(res, 200, { control });
  }

  if (pathname === '/api/runtime-details' && req.method === 'GET') {
    const engines = (await runtimeDetails.read(engineRegistry.runtimeDetailSpecs())).map(item => {
      const adapter = engineRegistry.get(item.id);
      return { ...item, ...(adapter?.label ? { label: adapter.label } : {}) };
    });
    externalBridge.checkEngineFingerprints();
    return json(res, 200, {
      host: os.hostname(),
      engines,
      workspace: collectionContext.getStore()?.project?.path || config.workspace,
    });
  }

  if (pathname === '/api/meta' && req.method === 'GET') {
    let initializeResult = codex.initializeResult;
    if (codexAvailable) {
      try { initializeResult = await codex.start(); } catch (error) { scopeState().fatalCodexError = error.message; scheduleCodexRestart(); }
    }
    const control = controlSnapshot();
    const autonomous = autonomousPolicySupport();
    const platform = engineRegistry.platformHealth();
    return json(res, 200, {
      app: 'codex-app-server-web', version: APP_VERSION, workspace: config.workspace,
      collection: collectionContext.getStore()?.collection || null, project: collectionContext.getStore()?.project || null,
      runtime: { bootId: scopeState().bootId, startedAt: scopeState().startedAt },
      status: platform.status, error: codexAvailable ? scopeState().fatalCodexError : null,
      platform, engines: platform.engines,
      plugins: {
        companions: {
          muse: Boolean(museJarvisApi?.enabled),
          dots: Boolean(dotsBridgeApi?.enabled),
          gemini: Boolean(geminiBridgeApi?.enabled),
        },
        memory: memoryRoutingEnabled(),
        browser: Boolean(cloudBrowserApi?.enabled),
        flow: Boolean(flowCreditsApi?.enabled),
        googleMonitor: googleMonitor.status().configured,
      },
      agyAvailableCommands: externalBridge.getAgyAvailableCommands(),
      schema: registry.summary(), initializeResult, access: { profile: config.accessProfile }, control,
      autonomous: { enabled: control.autonomousMode, effective: control.effectiveAutonomousMode, ...autonomous },
      protocolSupport: protocolSupportSummary(),
      capabilities: {
        experimentalApi: config.experimental,
        extensions: { 'openai/form': {}, ...(codexAvailable && config.mcpAppsEnabled ? { [MCP_APPS_EXTENSION]: { mimeTypes: [MCP_APPS_MIME] } } : {}) },
        optOutNotificationMethods: config.notificationOptOut, requestAttestation: false,
        mcpAppsHost: Boolean(codexAvailable && config.mcpAppsEnabled), mcpAppPermissions: config.mcpAppPermissions,
        dynamicToolHost: { enabled: Boolean(codexAvailable && !collectionContext.getStore()?.collection && dynamicToolHost.size > 0), tools: (codexAvailable && !collectionContext.getStore()?.collection) ? dynamicToolHost.size : 0, experimentalRequired: true },
        currentTimeHost: Boolean(codexAvailable && config.experimental && registry.getServerRequest('currentTime/read')),
        platformOnlyServerRequests: [...MACHINE_ONLY_SERVER_REQUESTS],
        autonomousExecution: { supported: autonomous.supported, effective: control.effectiveAutonomousMode },
        neutralMultiEngine: { enabled: true, mode: platform.mode, codexEnabled: platform.codexEnabled, codexAvailable: platform.codexAvailable },
        fileUploads: {
          supported: Boolean(registry.getRequest('fs/createDirectory') && registry.getRequest('fs/writeFile')),
          localImageInput: localImageInputSupported(),
          retentionDays: collectionContext.getStore()?.collection ? null : ATTACHMENT_RETENTION_DAYS,
          directory: ATTACHMENT_DIRECTORY,
          sizeLimit: config.maxAttachmentBytes,
          maxConcurrent: MAX_CONCURRENT_ATTACHMENT_UPLOADS,
          officialMethods: ['fs/createDirectory', 'fs/writeFile'],
        },
      },
      contract: {
        officialAppServerOnly: true, directCodexStateMutation: false, privateProtocol: false, transport: config.codexTransport,
        persistentOfficialAppServer: codexAvailable && config.codexTransport === 'websocket',
        neutralPlatformCapable: true,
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
  if (pathname === '/api/thread-rollover') return threadRolloverApi(req, res, url);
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
    const pendingServerRequests = [
      ...codex.pendingServerRequests()
        .filter((item) => !MACHINE_ONLY_SERVER_REQUESTS.has(item.method))
        .map(remapFromAttachedCodex)
        .filter((item) => collectionEventPayload('serverRequest', item, client, scope) !== undefined),
      ...externalBridge.pendingServerRequests()
        .filter((item) => collectionEventPayload('serverRequest', item, client, scope) !== undefined),
    ];
    const activePlans = activeOfficialPlanNotifications()
      .filter((item) => collectionEventPayload('notification', item, client, scope) !== undefined);
    const platform = engineRegistry.platformHealth();
    const connected = eventFrame('connected', { pendingServerRequests, activePlans, codexReady: codex.isReady(), codexAvailable, platformReady: platform.status === 'ready', platformMode: platform.mode, eventSequence, runtimeBootId: scopeState().bootId, runtimeStartedAt: scopeState().startedAt, jarvisActiveRun: museJarvisApi?.getActiveRun?.() || null, jarvisInteractions: museJarvisApi?.getInteractions?.() || [], dotsSnapshot: dotsBridgeApi?.getSnapshot?.() || null, geminiSnapshot: geminiBridgeApi?.getSnapshot?.() || null, deletedBrowserKeys: browserInvalidations() });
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
      const rpcCol = params?.threadId ? resolveCollectionForThreadSync(params.threadId) : null;
      const choice = Array.isArray(rpcCol?.accountApps) ? rpcCol.accountApps : null;
      if (rpcCol && Array.isArray(rpcCol.mcpServers) && params?.server && params.server !== 'codex_apps' && ['mcpServer/tool/call', 'mcpServer/resource/read'].includes(body.method)) {
        if (!rpcCol.mcpServers.includes(params.server)) {
          throw scopeError('MCP_SERVER_NOT_ALLOWED', '该 MCP 服务器未获此项目集合允许。', 403);
        }
      }
      if (Array.isArray(choice) && params?.server === 'codex_apps' && ['mcpServer/tool/call', 'mcpServer/resource/read'].includes(body.method)) {
        const [server, apps] = await Promise.all([
          findMcpServer(page => codex.request('mcpServerStatus/list', {
            detail: 'full', threadId: params.threadId, limit: 100, ...page,
          }, 20_000), 'codex_apps'),
          codex.request('app/installed', {}, 20_000),
        ]);
        const explicitTargets = [params.connectorId, params.target?.connectorId].filter(id => id !== undefined && id !== null);
        const allowed = body.method === 'mcpServer/tool/call'
          ? accountToolAllowed(choice, apps?.apps || [], server?.tools?.[params.tool])
          : accountResourceAllowed(choice, apps?.apps || [], server, params.uri)
            && explicitTargets.every(id => accountToolAllowed(choice, apps?.apps || [], { _meta: { connector_id: id } }));
        if (!Array.isArray(apps?.apps) || !allowed) {
          throw scopeError('ACCOUNT_APP_NOT_ALLOWED', '该账号连接器未获此集合允许或当前不可用。', 403);
        }
      }
      result = await submittedInputs().submit(body.method, params,
        () => requestOfficial(body.method, params, disconnect?.signal, body.clientRequestId, req.headers['x-cweb-history-detail']));
      if (rpcCol && body.method === 'mcpServerStatus/list' && Array.isArray(result?.data)) {
        const allowedMcp = Array.isArray(rpcCol.mcpServers) ? new Set(rpcCol.mcpServers) : null;
        let filteredServers = result.data.filter((server) => server.name === 'codex_apps' || !allowedMcp || allowedMcp.has(server.name));
        if (Array.isArray(choice)) {
          const apps = await codex.request('app/installed', {}, 20_000);
          if (!Array.isArray(apps?.apps)) throw scopeError('ACCOUNT_APPS_UNAVAILABLE', '无法确认账号连接器状态。', 503);
          filteredServers = filteredServers.map(server => {
            if (server.name !== 'codex_apps') return server;
            const tools = Object.fromEntries(Object.entries(server.tools || {}).filter(([, tool]) => accountToolAllowed(choice, apps.apps, tool)));
            const resources = (server.resources || []).filter(resource => accountResourceAllowed(choice, apps.apps, server, resource.uri));
            return { ...server, tools, resources, resourceTemplates: [] };
          });
        }
        result = { ...result, data: filteredServers };
      }
    }
    catch (error) {
      // A thread owned by another official client is still perfectly readable.
      // Treat every active-writer collision as an explicit read-only conflict
      // instead of leaking the upstream RPC error as a misleading HTTP 502.
      if (isArchivedThreadRejection(error)) {
        return json(res, 409, {
          error: 'THREAD_ARCHIVED',
          message: '会话已归档，请先在“已归档”列表中取消归档，再发送消息。此次消息未提交。',
          threadId: String(body.params?.threadId || ''),
        });
      }
      if (isActiveWriterRpcError(error)) {
        return json(res, 409, {
          error: 'THREAD_READ_ONLY',
          message: '该会话正在其他官方客户端运行，网页将以只读方式加载；任务结束后即可继续发送。',
          threadId: String(body.params?.threadId || ''),
        });
      }
      const threadId = String(body.params?.threadId || '');
      const nativeId = threadId ? neutralThreadsFor(config.stateDir).resolveCodexThreadId(threadId) || threadId : '';
      const unavailable = missingThreadResponse(body.method, error, threadId, nativeId)
        || missingThreadResponse(body.method, error, threadId);
      if (unavailable) return json(res, 404, unavailable);
      error.requestMethod = body.method;
      throw error;
    } finally { disconnect?.cleanup(); }
    if (body.method === 'thread/resume') indexConversationFiles('history', result);
    if (req.headers['x-cweb-history-assets'] === '1' && ['thread/read', 'thread/turns/list', 'thread/items/list'].includes(body.method)) {
      result = await submittedInputs().present(body.method, body.params, result);
      indexConversationFiles('history', result);
      const scope = new URLSearchParams();
      for (const key of ['collection', 'project']) if (url.searchParams.has(key)) scope.set(key, url.searchParams.get(key));
      result = await historyAssets().present(result, scope.size ? `?${scope}` : '');
    }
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
    if (externalBridge.hasPendingServerRequest(body.id)) {
      if (!controlState.webWriteEnabled) return rejectWebWrite(res, 'respond:external');
      const resolved = Object.hasOwn(body, 'error')
        ? externalBridge.respondToServerRequest(body.id, { cancelled: true, error: body.error })
        : externalBridge.respondToServerRequest(body.id, Object.hasOwn(body, 'result') ? body.result : {});
      if (!resolved) return json(res, 400, { error: '请选择有效选项，原请求仍在等待处理。' });
      resolveTrackedRequest(body.id, collectionContext.getStore()?.collection?.id || '', resolved);
      return json(res, 200, { ok: true });
    }
    const pending = codex.pendingServerRequests().find((item) => String(item.id) === String(body.id));
    if (!pending) return json(res, 404, { error: 'SERVER_REQUEST_NOT_PENDING' });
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
    resolveTrackedRequest(body.id, '', remapFromAttachedCodex(pending));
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
  if (collections.registryError) throw collections.registryError;
  if (req.method !== 'GET') {
    if (!requireOrigin(req, res)) return;
    if (!controlState.webWriteEnabled || config.accessProfile === 'read') return rejectWebWrite(res, 'collections/manage');
  }
  if (parts.length === 2 && req.method === 'GET') return json(res, 200, await collections.list());
  if (parts.length === 2 && req.method === 'POST') {
    const body = jsonObjectBody(await readJson(req, config.bodyLimit));
    const collection = await collections.create({
      name: body.name,
      mcpServers: body.mcpServers === undefined ? [] : body.mcpServers,
      accountApps: body.accountApps,
    });
    pushEvent('collectionsChanged', { action: 'created', id: collection.id, collection });
    return json(res, 201, { collection });
  }
  if (parts.length === 3 && parts[2] === 'settings' && req.method === 'PATCH') {
    const body = jsonObjectBody(await readJson(req, 64 * 1024));
    const updated = await collections.setRoot(body.root);
    pushEvent('collectionsChanged', { action: 'settings', root: updated.root });
    return json(res, 200, updated);
  }
  if (parts.length === 3 && parts[2] === 'directories') {
    if (req.method === 'GET') {
      const directory = url.searchParams.get('path') || collections.data.root;
      return json(res, 200, await browseCollectionDirectories(directory, { stateDir: hostConfig.stateDir }));
    }
    if (req.method === 'POST') {
      const body = jsonObjectBody(await readJson(req, 64 * 1024));
      return json(res, 201, await createCollectionDirectory(body.parent, body.name, {
        pathGuard: (candidate) => collections.assertPathOutsideCollections(candidate),
      }));
    }
    return json(res, 405, { error: 'METHOD_NOT_ALLOWED' });
  }
  if (parts.length === 3 && parts[2] === 'allocations' && req.method === 'GET') {
    const forceRefresh = url.searchParams.get('refresh') === '1';
    const [personalRes, allRes, mcpRes, appsRes] = await Promise.allSettled([
      chatgptMcpHub.catalog({ forceRefresh, scopeMode: 'personal' }),
      chatgptMcpHub.catalog({ forceRefresh: false, scopeMode: 'all' }),
      collections.mcpServers(),
      collections.accountApps({ refresh: forceRefresh, requireInventory: true }),
    ]);
    const personalCat = personalRes.status === 'fulfilled' ? personalRes.value : null;
    const allCat = allRes.status === 'fulfilled' ? allRes.value : null;
    const codexServers = mcpRes.status === 'fulfilled' ? mcpRes.value : [];
    const accountApps = appsRes.status === 'fulfilled' ? (appsRes.value?.apps || []) : [];
    if (!personalCat && mcpRes.status === 'rejected' && appsRes.status === 'rejected') {
      throw appsRes.reason || mcpRes.reason;
    }
    return json(res, 200, buildCollectionAllocationsCatalog({
      personalCatalog: personalCat,
      allCatalog: allCat,
      codexServers,
      accountApps,
      additionalAccountApps: hostConfig.sharedAccountAppIds,
    }));
  }
  if (parts.length === 3 && parts[2] === 'mcp-servers' && req.method === 'GET') {
    return json(res, 200, { servers: await collections.mcpServers() });
  }
  if (parts.length === 3 && parts[2] === 'account-apps' && req.method === 'GET') {
    const [inventory, tools] = await Promise.all([
      collections.accountApps({ refresh: true, requireInventory: true }), collectionToolSummary(),
    ]);
    return json(res, 200, { apps: inventory.apps.map(app => ({ ...app, channel: accountChannel(app.id) })), tools });
  }
  const id = parts[2];
  if (!id) return json(res, 404, { error: 'NOT_FOUND' });

  const isMemoryRoute = (parts.length === 4 && parts[3] === 'memory')
    || (parts.length === 6 && parts[3] === 'projects' && parts[5] === 'memory');
  if (isMemoryRoute) {
    if (req.method === 'GET') return json(res, 200, await collections.getMemory(id));
    if (req.method === 'PATCH') {
      const body = jsonObjectBody(await readJson(req, 256 * 1024));
      const memory = await collections.setMemory(id, { instructions: body.instructions, revision: body.revision });
      pushEvent('collectionsChanged', { action: 'memory', id });
      return json(res, 200, memory);
    }
    return json(res, 405, { error: 'METHOD_NOT_ALLOWED' });
  }
  if (parts.length === 4 && parts[3] === 'mcp-servers' && req.method === 'PATCH') {
    const body = jsonObjectBody(await readJson(req, config.bodyLimit));
    const updated = await collections.setMcpServers(id, body.mcpServers, body.accountApps);
    pushEvent('collectionsChanged', { action: 'mcp', id, collection: updated.collection });
    return json(res, 200, updated);
  }
  if (parts.length === 4 && parts[3] === 'threads' && req.method === 'POST') {
    const body = jsonObjectBody(await readJson(req, 64 * 1024));
    const threadId = String(body.threadId || '').trim();
    const collection = await attachExistingThread(id, threadId);
    pushEvent('collectionsChanged', { action: 'threadAttached', id, threadId, collection });
    return json(res, 200, { ok: true, collection, threadId });
  }
  if (parts.length === 5 && parts[3] === 'threads' && req.method === 'DELETE') {
    const threadId = decodeURIComponent(parts[4] || '').trim();
    const owner = await resolveCollectionForThread(threadId);
    if (!owner || owner.id !== id) throw scopeError('COLLECTION_THREAD_NOT_FOUND', '会话不属于该集合，请刷新后重试。', 404);
    if (await collectionThreadBusy(threadId)) throw scopeError('COLLECTION_BUSY', '请等待此会话结束后再移出。', 409);
    const detached = await collections.detachThread(threadId, { collectionId: id });
    if (detached) neutralThreadsFor(hostConfig.stateDir).update(threadId, { collectionId: null });
    invalidateCollectionTools(threadId);
    if (!detached) throw scopeError('COLLECTION_THREAD_CHANGED', '会话归属已改变，请刷新后重试。', 409);
    appliedThreadMcpRev.delete(threadId);
    pushEvent('collectionsChanged', { action: 'threadDetached', id, threadId, detached });
    return json(res, 200, { ok: true, detached, threadId });
  }
  if (parts.length === 4 && parts[3] === 'usage' && req.method === 'GET') {
    return json(res, 200, await collections.usage(id, {
      ...collectionInspection, confirmDeletion: url.searchParams.get('intent') === 'delete',
    }));
  }
  if (parts.length === 3 && req.method === 'PATCH') {
    const body = jsonObjectBody(await readJson(req, 64 * 1024));
    const collection = await collections.rename(id, body.name);
    pushEvent('collectionsChanged', { action: 'renamed', id, collection });
    return json(res, 200, { collection });
  }
  if (parts.length === 3 && req.method === 'DELETE') {
    const body = jsonObjectBody(await readJson(req, 64 * 1024));
    if (typeof body.revision !== 'string' || !body.revision) {
      throw scopeError('COLLECTION_CHANGED', '请重新打开删除确认，核对最新的集合内容。', 409);
    }
    const result = await collections.delete(id, body.confirmName, {
      ...collectionInspection, revision: body.revision, isThreadActive: collectionThreadBusy,
      prepare: prepareCollectionPurge,
      beforeDelete: purgeCollectionAssets,
      deleteThread: (tid, col, plan) => sendOfficialWithContextPolicy('thread/delete', { threadId: tid }, undefined, plan),
      verifyThreads: verifyCollectionPurge,
      onDeleted: async (col, ids, plan) => {
        conversationFiles.forgetRemovedUploads(col.path, plan.uploads);
        forgetAttachmentWorkspace(hostConfig.stateDir, col.path);
        trackedAttachmentWorkspaces.delete(path.resolve(col.path));
        modelSettings.update({ scopeKey: modelScopeKey(col.id), model: null });
        taskNotifications?.store.removeThreads(col.id, plan.allIds);
        schedules.removeScope(col.id, plan.allIds);
        if (schedules.scopeStorage(col.id, plan.allIds).jobs || taskNotifications?.store.threadBytes(col.id, plan.allIds)) {
          throw scopeError('COLLECTION_REMAINS', '任务或通知记录未清理完整，请重试。', 503);
        }
      },
    });
    if (result.deleted) {
      browserInvalidations(result);
      pushEvent('collectionsChanged', { action: 'deleted', id: result.id, deletedThreadIds: result.deletedThreadIds });
    }
    return json(res, 200, result);
  }
  return json(res, 404, { error: 'NOT_FOUND' });
}

async function guardCollectionRequest(method, params) {
  if (!params || typeof params !== 'object') return;
  const tid = typeof params.threadId === 'string' ? params.threadId.trim() : '';
  if (!tid) return;
  if (methodRisk(method) !== 'read') assertThreadNotRollingOver(tid);
  const col = resolveCollectionForThreadSync(tid, typeof params.cwd === 'string' ? params.cwd : '');
  if (!col) return;
  if (collections.operations.has(col.id)) {
    throw scopeError('COLLECTION_BUSY', '该项目集合正在执行管理操作，请稍候重试。', 409);
  }
  if (method === 'turn/start' || method === 'turn/steer') {
    attachCollectionTurnMemory(method, params, col);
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

const companionsHub = createCompanionsHub({
  config: hostConfig, unattendedReview,
  onThreadDeleted(provider, tid) {
    const prefix = provider === 'muse' ? 'jarvis' : provider;
    taskNotifications?.store.removeThreads('', new Set([prefix + ':' + tid]));
    pendingReviewPushes.delete(provider + ':' + tid);
  },
});
await companionsHub.init();
externalBridge.setCompanionsHub(companionsHub);
for (const provider of COMPANION_SCHEDULE_ORDER) {
  const adapter = companionsHub[provider];
  if (adapter?.enabled) adapter.subscribe(event => observeScheduleReceipt(schedules, provider, event));
}
museJarvisApi = createMuseJarvisHandler({ config: hostConfig, json, readJson, requireAuth, requireOrigin, secureHeaders, pushService: taskNotifications, onEvent: (ev) => pushEvent('jarvisEvent', ev), companionsHub });
dotsBridgeApi = createDotsBridgeHandler({ config: hostConfig, json, readJson, requireAuth, requireOrigin, secureHeaders, pushService: taskNotifications, onEvent: (ev) => pushEvent('dotsEvent', ev), companionsHub });
geminiBridgeApi = createGeminiBridgeHandler({ config: hostConfig, json, readJson, requireAuth, requireOrigin, secureHeaders, pushService: taskNotifications, onEvent: (ev) => pushEvent('geminiEvent', ev), companionsHub,
  canManageChannels: () => controlState.webWriteEnabled && hostConfig.accessProfile !== 'read',
  reviewRelayActive: () => cloudBrowserApi?.hasReviewRelay() === true,
});
cloudBrowserApi = createCloudBrowserHandler({
  config: hostConfig, json, requireAuth, requireOrigin,
  expiredDotsDispatch: receipt => schedules.failedAfterTimeout(receipt, COMPANION_SCHEDULE_SPECS.dots),
  canReview: session => controlState.webWriteEnabled && hostConfig.accessProfile !== 'read'
    && (!session || sessions.has(session)),
  onReview(provider, run, card) {
    const prefix = provider === 'muse' ? 'jarvis' : provider;
    const label = { dots: 'Dots', muse: 'Muse', gemini: 'Gemini' }[provider];
    const rememberPush = (slotKey, reqMsg) => {
      pendingReviewPushes.set(slotKey, reqMsg);
      while (pendingReviewPushes.size > 128) pendingReviewPushes.delete(pendingReviewPushes.keys().next().value);
    };
    const clearPush = (slotKey) => {
      const prev = pendingReviewPushes.get(slotKey);
      if (!prev) return;
      pendingReviewPushes.delete(slotKey);
      taskNotifications?.resolveRequest(prev, '');
    };
    if (card?.unassigned) {
      if (!taskNotifications) return;
      const threadId = prefix + ':main';
      const title = label + (card.manual === 'unknown' ? ' · 未能确认自动允许结果，请核对原网页'
        : card.manual === 'still_open' ? ' · 已提交允许，原网页仍在等待'
        : card.manual === 'changed' ? ' · 请求已变化，未能自动允许'
        : card.manual === 'native' ? ' · 检测到浏览器弹框，请核对原网页'
        : card.manual === 'popup' ? ' · 检测到独立弹窗，请核对原网页'
        : card.manual === 'owner' ? ' · 原网页请本人确认消息来源'
        : card.manual === 'blocked' ? ' · 平台未执行原请求'
        : ' · 检测到网页提示，请核对原网页');
      const reqMsg = { method: 'item/tool/requestUserInput', id: 'review-' + card.id,
        params: { threadId } };
      taskNotifications.watch('', threadId, title, provider);
      taskNotifications.observeRequest(reqMsg, '', title, card.beforePush);
      rememberPush(provider + ':__site__', reqMsg);
      return;
    }
    if (run?.thread_id?.startsWith('cweb_')) {
      // The external bridge emits the approval in the owning conversation.
      // Keep the page check local, out of the serialized request.
      const slot = provider + ':' + run.thread_id;
      if (card?.beforePush) rememberPush(slot, { turnId: run.turn_id, beforePush: card.beforePush });
      else pendingReviewPushes.delete(slot);
      companionsHub[provider]?.signalNativeApproval?.({
        ...run, approval_hint: !!card, approval_card: card?.id || '', approval_confirmed: !!card,
        approval_manual: card?.manual || '', review_observed: true,
        approval_target: card?.target || '', approval_episode: card?.id || '',
      });
      return;
    }
    if (!card) {
      if (run?.thread_id) clearPush(provider + ':' + run.thread_id);
      return;
    }
    if ((run.approval_hint && run.approval_card && !unattendedReview()) || !taskNotifications) return;
    const threadId = prefix + ':' + run.thread_id;
    const title = label + (card.manual === 'owner' ? ' · 原网页请本人确认消息来源'
      : card.manual === 'unknown' ? ' · 未能确认自动允许结果，请核对原网页'
      : card.manual === 'still_open' ? ' · 已提交允许，原网页仍在等待'
      : card.manual === 'changed' ? ' · 请求已变化，未能自动允许'
      : card.manual === 'blocked' ? ' · 平台未执行原请求'
      : card.manual === 'multiple' ? ' · 已检测到多个网页提示'
      : card.manual === 'background' ? ' · 后台任务需要查看'
      : card.manual === 'group' ? ' · 检测到多项审批请求'
      : card.manual === 'recovery' ? ' · 网页正在恢复审批卡'
      : card.manual === 'native' ? ' · 检测到浏览器弹框'
      : card.manual === 'popup' ? ' · 检测到独立弹窗'
      : card.manual === 'review' ? ' · 已检测到网页确认请求'
      : card.manual ? ' · 已检测到弹框，请核对用途' : ' · 已检测到网页授权请求');
    const reqMsg = { method: 'item/tool/requestUserInput', id: 'review-' + card.id,
      params: { threadId, turnId: run.turn_id } };
    taskNotifications.watch('', threadId, title, provider);
    taskNotifications.observeRequest(reqMsg, '', title, card.beforePush);
    rememberPush(provider + ':' + run.thread_id, reqMsg);
  },
});
flowCreditsApi = createFlowCreditsHandler({ config: hostConfig, json, readJson, requireAuth, requireOrigin, secureHeaders });
const colabPushWatcher = createColabPushWatcher({
  googleMonitor,
  pushService: taskNotifications,
  onObservation: (data) => externalBridge.customProviders.observeColab(data),
  onStatusChanged: (data) => pushEvent('colabStatusChanged', data),
});
let startupColabCheckTimer = null;
const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
    if (url.pathname === '/healthz') return json(res, 200, { status: 'ok' });
    if (companionsHub.enabled && (
      url.pathname === '/.well-known/oauth-protected-resource/companions/mcp'
      || url.pathname === '/companions/mcp'
      || url.pathname.startsWith('/companions/doorbell/')
      || url.pathname.startsWith('/companions/gemini-media/')
      || url.pathname.startsWith('/muse-mcp/doorbell/')
    )) {
      if (await companionsHub.handlePublicRequest(req, res, url)) return;
    }
    if (url.pathname === '/readyz') {
      const platform = engineRegistry.platformHealth();
      const ready = !shuttingDown && platform.status === 'ready';
      return json(res, ready ? 200 : 503, {
        status: ready ? 'ready' : 'not-ready',
        mode: platform.mode,
        codexReady: codex.isReady(),
        readyEngines: platform.readyEngines,
      });
    }
    if (url.pathname === '/api/conversation-settings' || url.pathname === '/api/conversations') {
      return await conversationsApi(req, res, url);
    }
    if (url.pathname === '/api/sandbox-sessions') {
      return await sandboxSessionsApi(req, res, url);
    }
    if (url.pathname === '/api/mcp/chatgpt' || url.pathname.startsWith('/api/mcp/chatgpt/')) {
      if (!authenticatedMcp(req, url)) return json(res, 401, { error: 'AUTH_REQUIRED' });
      const collectionId = req.method === 'GET' ? String(url.searchParams.get('collection') || '').trim() : '';
      if (collectionId && (url.pathname === '/api/mcp/chatgpt' || url.pathname === '/api/mcp/chatgpt/status')) {
        const current = await collections.get(collectionId);
        const forceRefresh = url.searchParams.get('refresh') === '1';
        const cat = await chatgptMcpHub.catalog({ forceRefresh, scopeMode: 'all' });
        const policy = { mcpServers: current.mcpServers, accountApps: current.accountApps };
        const subMcps = cat.subMcps.filter(s => subMcpAllowedByPolicy(s, policy));
        const totalTools = subMcps.reduce((sum, s) => sum + (s.toolCount || 0), 0);
        return json(res, 200, {
          ok: true,
          name: 'cweb_chatgpt',
          scopeMode: 'collection',
          collectionId,
          totalSubMcps: subMcps.length,
          totalTools,
          subMcps,
          updatedAt: cat.updatedAt,
        });
      }
      return await chatgptMcpHub.handleHttpRequest(req, res, url);
    }
    if (url.pathname.startsWith('/api/push/')) return await api(req,res,url);
    if (url.pathname.startsWith('/api/collections')) return await collectionApi(req, res, url);
    if (/^\/api\/schedules(?:\/|$)/.test(url.pathname)) return await schedulesApi(req,res,url);
    if (/^\/api\/companions(?:\/|$)/.test(url.pathname)) return await companionsHub.handleAdminApi(req, res, url, { json, requireAuth, requireOrigin });
    if (/^\/api\/muse(?:\/|$)/.test(url.pathname)) return await museJarvisApi(req, res, url);
    if (/^\/api\/dots(?:\/|$)/.test(url.pathname)) return await dotsBridgeApi(req, res, url);
    if (/^\/api\/gemini(?:\/|$)/.test(url.pathname)) return await geminiBridgeApi(req, res, url);
    if (/^\/api\/cloud-browser(?:\/|$)/.test(url.pathname)) return await cloudBrowserApi(req, res, url);
    if (/^\/api\/flow\/(?:credits|outputs)(?:\/|$)/.test(url.pathname)) return await flowCreditsApi(req, res, url);
    if (url.pathname.startsWith('/api/')) {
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

async function recoverPendingQueuesOnStartup() {
  if (startupQueueRecoveryDone || shuttingDown || externalBridge.shuttingDown) return;
  startupQueueRecoveryDone = true;
  if (!controlState.webWriteEnabled || hostConfig.accessProfile === 'read') return;
  try {
    const recovered = await externalBridge.recoverStartupQueues(hostConfig.stateDir);
    for (const threadId of recovered.autoDispatchThreadIds) {
      if (shuttingDown) return;
      void settleThreadPromptQueue(threadId, 'completed', { automatic: true });
    }
  } catch (error) {
    console.error(`[external-queue] startup recovery failed: ${error?.message || error}`);
  }
}

const sandboxSweepTimer = setInterval(() => {
  void sweepSandboxSessions();
}, Math.max(5_000, Number(process.env.CWEB_SANDBOX_SWEEP_MS) || 5 * 60 * 1000));
sandboxSweepTimer.unref?.();

const lifecycleMaintenanceTimer = setInterval(() => {
  void runHostLifecycleMaintenanceOnce();
}, 6 * 60 * 60 * 1000);
lifecycleMaintenanceTimer.unref?.();

let startupSandboxTimer = null;
let startupLifecycleTimer = null;

server.listen(config.port, config.host, async () => {
  const startupHealth = engineRegistry.platformHealth();
  console.log(`Codex App Server Web listening on http://${config.host}:${server.address().port}`);
  console.log(`Platform mode: ${startupHealth.mode} (Codex: ${codexAvailable ? registry.version : (config.codexEnabled ? 'unavailable' : 'disabled')}; engines: ${engineRegistry.ids().join(', ')})`);
  console.log(`Schema: ${registry.digest.slice(0, 16)} (${registry.requests.length} requests${registry.isNeutral ? ', neutral-fallback' : ''})`);
  console.log(`Access profile: ${config.accessProfile}`);
  if (codexAvailable) {
    console.log(`Official transport: ${config.codexTransport}${config.codexTransport === 'websocket' ? ` ${config.codexServerUrl}` : ''}`);
  }
  console.log(`MCP Apps Host: ${codexAvailable && config.mcpAppsEnabled ? 'enabled' : 'disabled'}; Dynamic Tool Host: ${codexAvailable ? dynamicToolHost.size : 0} configured`);
  scheduleWorker.start();
  taskNotifications?.start();
  cloudBrowserApi.monitorCompanions(companionsHub);
  museJarvisApi.startProactiveMonitor?.({ onProactive: (ev) => pushEvent('jarvisProactive', ev) });
  dotsBridgeApi.startEventRelay?.();
  geminiBridgeApi.startEventRelay?.();
  const runPostStartMaintenance = async () => {
    await recoverPendingQueuesOnStartup();
    void runAttachmentMaintenanceOnce();
    if (process.env.CWEB_SANDBOX_SWEEP_ON_START !== '0') {
      startupSandboxTimer = setTimeout(() => { void sweepSandboxSessions(); }, 3_000);
      startupSandboxTimer.unref?.();
    }
    if (process.env.CWEB_LIFECYCLE_MAINTENANCE_ON_START !== '0') {
      startupLifecycleTimer = setTimeout(() => { void runHostLifecycleMaintenanceOnce(); }, 45_000);
      startupLifecycleTimer.unref?.();
    }
    if (googleMonitor.status().configured) {
      startupColabCheckTimer = setTimeout(() => { void colabPushWatcher.pollOnce(); }, 5_000);
      startupColabCheckTimer.unref?.();
    }
  };
  if (codexAvailable) {
    try {
      await codex.start();
      await runPostStartMaintenance();
    }
    catch (error) { scopeState().fatalCodexError = error.message; console.error(`Codex App Server failed: ${error.message}`); scheduleCodexRestart(); }
  } else {
    void chatgptMcpHub.catalog().catch(() => {});
    await runPostStartMaintenance();
  }
});

async function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  scheduleWorker?.stop();
  cloudBrowserApi?.stopMonitoring();
  museJarvisApi?.stopProactiveMonitor?.();
  dotsBridgeApi?.stopEventRelay?.();
  geminiBridgeApi?.stopEventRelay?.();
  colabPushWatcher?.close?.();
  await companionsHub?.close?.().catch(() => {});
  console.log(`Shutting down (${signal})`);
  if (scopeState().restartTimer) clearTimeout(scopeState().restartTimer);
  if (startupSandboxTimer) clearTimeout(startupSandboxTimer);
  if (startupLifecycleTimer) clearTimeout(startupLifecycleTimer);
  if (startupColabCheckTimer) clearTimeout(startupColabCheckTimer);
  clearInterval(attachmentMaintenanceTimer);
  if (!attachmentMaintenanceInFlight) conversationFiles.close();
  clearInterval(sandboxSweepTimer);
  clearInterval(lifecycleMaintenanceTimer);
  if (lifecycleContinuationTimer) clearTimeout(lifecycleContinuationTimer);
  await externalBridge.prepareShutdown().catch((error) => {
    console.error(`[external-queue] shutdown flush error: ${error?.message || error}`);
  });
  pushEvent('webRestarting', { reason: 'service-shutdown', runtimeBootId });
  for (const res of [...sseClients.keys()]) {
    removeSseClient(res);
    try { res.end(); } catch { try { res.destroy(); } catch { /* ignore */ } }
  }
  dynamicToolHost.close();
  sharedMcpRelay.close();
  void chatgptMcpHub.close();
  try { sandboxHistory.close(); } catch { /* ignore */ }
  for (const store of rolloverHistories.values()) {
    try { store.close(); } catch { /* ignore */ }
  }
  rolloverHistories.clear();
  externalBridge.closeColdArchives();
  server.close();
  server.closeAllConnections?.();
  server.closeIdleConnections?.();
  void legacyHistory.close();
  codex.close();
  const force = setTimeout(() => process.exit(1), 12_000); force.unref();
  await taskNotifications?.close();
  await collections.close();
  clearTimeout(force);
  process.exit(0);
}
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
