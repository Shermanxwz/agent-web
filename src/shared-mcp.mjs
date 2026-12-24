import { setTimeout as sleep } from 'node:timers/promises';
import http from 'node:http';
import { collectMcpPages } from '../public/mcp-catalog.js';
import { scheduleTool, scheduleToolForThread } from './schedule-worker.mjs';
import fs from 'node:fs/promises';
import { randomBytes, createHash } from 'node:crypto';
import { CodexRpcError } from './codex-client.mjs';
import { accountToolAllowed, accountResourceAllowed } from './collection-apps.mjs';
import { collectDirectDuplicateConnectorIds, collectDirectDuplicateServerNames, directServerAllowedByPolicy, enrichChatgptToolResult, extractToolLinkAccounts, getMcpServerIcons, isCustomUserMcpAppId, isDefaultSharedAccountApp, mapDirectDuplicateConnectors, mapDirectDuplicateServers, normalizeToolDefinition, syncAntigravityMcpInstructions } from './cweb-chatgpt-mcp.mjs';

export const SHARED_MCP_NAME = 'cweb_chatgpt';
export async function readRecordedRolloutModel(rolloutPath) {
  const filePath = typeof rolloutPath === 'string' ? rolloutPath.trim() : '';
  if (!filePath || !filePath.endsWith('.jsonl')) return '';
  let handle;
  try {
    handle = await fs.open(filePath, 'r');
    const stat = await handle.stat();
    const size = Number(stat?.size || 0);
    if (size <= 0) return '';
    const pattern = /"type"\s*:\s*"(?:turn_context|session_meta)"[^\n]*?"model"\s*:\s*"([^"]+)"/g;
    const isNonCodexModel = (val) => /^(agy|dsh|custom|cweb)\//i.test(val);
    const extractFromSlice = async (start, length) => {
      const buf = Buffer.allocUnsafe(length);
      const { bytesRead } = await handle.read(buf, 0, length, start);
      const chunk = buf.subarray(0, bytesRead).toString('utf8');
      let match;
      let lastModel = '';
      pattern.lastIndex = 0;
      while ((match = pattern.exec(chunk)) !== null) {
        if (match[1]) lastModel = match[1].trim();
      }
      return lastModel && !isNonCodexModel(lastModel) ? lastModel : '';
    };
    const chunkSize = 512 * 1024;
    let scannedStart = size;
    for (let end = size, steps = 0; end > 0 && steps < 16; end -= chunkSize, steps += 1) {
      const start = Math.max(0, end - chunkSize);
      scannedStart = start;
      const length = Math.min(size - start, chunkSize + 4096);
      const found = await extractFromSlice(start, length);
      if (found) return found;
    }
    if (scannedStart > 0) {
      const headFound = await extractFromSlice(0, Math.min(size, chunkSize));
      if (headFound) return headFound;
    }
    return '';
  } catch {
    return '';
  } finally {
    await handle?.close().catch(() => {});
  }
}

function normalizeRolloutCollaborationMode(raw) {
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
      developer_instructions: null,
    },
  };
}

export async function readRecordedRolloutCollaborationMode(rolloutPath) {
  const filePath = typeof rolloutPath === 'string' ? rolloutPath.trim() : '';
  if (!filePath || !filePath.endsWith('.jsonl')) return null;
  let handle;
  try {
    handle = await fs.open(filePath, 'r');
    const stat = await handle.stat();
    const size = Number(stat?.size || 0);
    if (size <= 0) return null;
    const chunkSize = 512 * 1024;
    for (let end = size, steps = 0; end > 0 && steps < 16; end -= chunkSize, steps += 1) {
      const start = Math.max(0, end - chunkSize);
      const length = Math.min(size - start, chunkSize + 4096);
      const buf = Buffer.allocUnsafe(length);
      const { bytesRead } = await handle.read(buf, 0, length, start);
      const lines = buf.subarray(0, bytesRead).toString('utf8').split(/\r?\n/);
      // If we started mid-line on an interior chunk, skip the partial first line.
      const lowerBound = start > 0 ? 1 : 0;
      for (let i = lines.length - 1; i >= lowerBound; i -= 1) {
        const line = lines[i];
        if (!line || (!line.includes('"thread_settings_applied"') && !line.includes('"turn_context"'))) continue;
        let obj;
        try { obj = JSON.parse(line); } catch { continue; }
        if (obj?.type === 'event_msg' && obj.payload?.type === 'thread_settings_applied') {
          const ts = obj.payload.thread_settings;
          if (ts && typeof ts === 'object' && Object.hasOwn(ts, 'collaboration_mode')) {
            return normalizeRolloutCollaborationMode(ts.collaboration_mode);
          }
        }
        if (obj?.type === 'turn_context' && obj.payload && Object.hasOwn(obj.payload, 'collaboration_mode')) {
          return normalizeRolloutCollaborationMode(obj.payload.collaboration_mode);
        }
      }
    }
    return null;
  } catch {
    return null;
  } finally {
    await handle?.close().catch(() => {});
  }
}
export async function prepareSharedMcpThread(client, { threadId, status, model, path: rolloutPath }, resumeDescriptor, signal, { config = null, onResumedCold = null } = {}) {
  // thread/start already loads an empty thread without a rollout file. Resuming
  // it would fail with "no rollout found"; only cold persisted threads need it.
  if (status?.type !== 'notLoaded') return;
  if (!resumeDescriptor) throw Error('Official runtime cannot load this MCP conversation');
  const fields = resumeDescriptor.paramsSchema?.properties || {};
  let resumeModel = '';
  if (fields.model && rolloutPath) {
    resumeModel = await readRecordedRolloutModel(rolloutPath);
  }
  if (!resumeModel && typeof model === 'string') {
    const candidate = model.trim();
    if (candidate && !/^(agy|dsh|custom|cweb)\//i.test(candidate)) resumeModel = candidate;
  }
  const hasConfig = Boolean(config && typeof config === 'object' && !Array.isArray(config) && Object.keys(config).length);
  await client.request('thread/resume', {
    threadId,
    ...(fields.excludeTurns ? { excludeTurns: true } : {}),
    ...(fields.model && resumeModel ? { model: resumeModel } : {}),
    ...(hasConfig ? { config } : {}),
  }, 60_000, signal);
  if (hasConfig) onResumedCold?.(threadId);
}
export async function recoverSharedMcpThread(client, threadId, resumeDescriptor, signal, { config = null, onResumedCold = null } = {}) {
  // Read the captured runtime's current metadata, not a cached model or another
  // thread from thread/list. A lost ephemeral thread must fail, never be replaced.
  const result = await client.request('thread/read', { threadId, includeTurns: false }, 30_000, signal);
  const thread = result?.thread || result;
  if (thread?.id !== threadId) throw Error('Official runtime could not identify this MCP conversation');
  const wasCold = thread?.status?.type === 'notLoaded';
  await prepareSharedMcpThread(client, { ...thread, threadId, status: { type: 'notLoaded' } }, resumeDescriptor, signal, {
    config,
    onResumedCold: wasCold ? onResumedCold : null,
  });
}

class SharedMcpThreadNotLoadedError extends Error {
  constructor(cause) { super(cause.message, { cause }); }
}
const versions = new Set(['2024-11-05', '2025-03-26', '2025-06-18', '2025-11-25']);
const fail = (message, code = -32602) => Object.assign(new Error(message), { rpcCode: code });
const object = value => value && typeof value === 'object' && !Array.isArray(value);
function omitNullFields(value, keys) {
  const result = { ...value };
  for (const key of keys) if (result[key] == null) delete result[key];
  return result;
}
export function sharedToolName(server, name) {
  const key = `${server}\0${name}`;
  const readable = (server === 'codex_apps' ? name : `${server}_${name}`).replace(/[^a-zA-Z0-9_-]/g, '_');
  return `${readable.slice(0, 53)}_${createHash('sha256').update(key).digest('hex').slice(0, 10)}`;
}
const resourceUri = (server, uri) => `cweb-mcp://resource/${Buffer.from(JSON.stringify([server, uri])).toString('base64url')}`;
const discoveryTools = [
  { name: 'search_tools', description: 'Search the direct server MCP tools (/etc/cweb-chatgpt/upstreams.json) and fallback connectors authorized for this conversation. Search by service/tool name or English keywords (e.g. memory, github, CI). Returns exact tool names, descriptions and input schemas. Search before calling. An empty query lists tools; use nextOffset to continue.',
    inputSchema: { type: 'object', properties: { query: { type: 'string', maxLength: 500 }, limit: { type: 'integer', minimum: 1 }, offset: { type: 'integer', minimum: 0 } }, required: ['query'], additionalProperties: false },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } },
  { name: 'call_tool', description: 'Call one exact tool returned by search_tools. Supply its name and an arguments object matching the returned input schema. Actions may change external data: follow the user’s authorization and the tool description. Credentials and collection permissions are handled by Codex.',
    inputSchema: { type: 'object', properties: { name: { type: 'string' }, arguments: { type: 'object', additionalProperties: true } }, required: ['name', 'arguments'], additionalProperties: false },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true } },
];

function isReadOnlySharedTool(name, tool) {
  if (tool?.annotations?.destructiveHint === true || tool?.annotations?.readOnlyHint === false) return false;
  if (tool?.annotations?.readOnlyHint === true) return true;
  return !/(?:^|[_.-])(create|write|edit|update|delete|remove|destroy|push|merge|post|put|patch|send|submit|deploy|run|exec|kill|restart|cancel|revoke|install|uninstall)(?:$|[_.-])/i.test(String(name || ''));
}

// All credentials stay in the official client. A lease grants only one running
// turn access to its captured runtime; callers cannot supply a different thread.
export class SharedMcpRelay {
  constructor() { this.leases = new Map(); this.server = null; this.listening = null; }
  async listen() {
    if (this.listening) return this.listening;
    const server = this.server = http.createServer((req, res) => void this.handle(req, res));
    server.headersTimeout = 10_000;
    server.requestTimeout = 610_000;
    server.maxHeadersCount = 32;
    this.listening = new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => { server.unref(); resolve(`http://127.0.0.1:${server.address().port}/rpc`); });
    });
    return this.listening;
  }
  async open({ threadId, request, recoverThread = null, policy = async () => ({}), writable = () => true, readOnly = false, subMcpCatalog = null, directUpstreams = null, scheduleCreate = null }) {
    if (!threadId || typeof request !== 'function') throw Error('Shared MCP requires an official thread and client');
    const url = await this.listen(), token = randomBytes(32).toString('hex');
    const lease = { threadId, request, scheduleCreate, recoverThread, policy, writable, readOnly: Boolean(readOnly), subMcpCatalog, directUpstreams, abort: new AbortController(), pendingCatalog: null, pendingRecovery: null, recoveryGeneration: 0, discovered: new Set(), inFlight: 0 };
    this.leases.set(token, lease);
    return { env: { CWEB_SHARED_MCP_URL: url, CWEB_SHARED_MCP_LEASE: token },
      setReadOnly: (nextReadOnly) => { lease.readOnly = Boolean(nextReadOnly); },
      close: () => { this.leases.delete(token); lease.abort.abort(); } };
  }
  async #threadRequest(lease, method, params, timeout) {
    try { return await lease.request(method, params, timeout, lease.abort.signal); }
    catch (error) {
      // Only the official pre-dispatch missing-thread error is safe to retry.
      // Tool error results, transport failures and similar text are ambiguous.
      if (error instanceof CodexRpcError && error.rpc?.code === -32600
        && error.rpc.message === `thread not found: ${lease.threadId}`) {
        throw new SharedMcpThreadNotLoadedError(error);
      }
      throw error;
    }
  }
  async #recoverThread(lease, generation) {
    if (lease.recoveryGeneration !== generation) return;
    if (lease.pendingRecovery) return lease.pendingRecovery;
    const checkLease = async () => {
      if (lease.abort.signal.aborted) throw fail('任务已结束，MCP 连接已失效。', -32000);
      const policy = typeof lease.policy === 'function' ? await lease.policy() : {};
      if (policy.closed) throw fail('项目集合已停止，MCP 连接已失效。', -32000);
      if (lease.abort.signal.aborted) throw fail('任务已结束，MCP 连接已失效。', -32000);
      if (!lease.writable()) throw fail('当前 Web 操作已暂停。', -32000);
    };
    const pending = (async () => {
      await checkLease();
      await lease.recoverThread(lease.abort.signal);
      await checkLease();
      // A retry must rebuild the catalog and recheck current permissions. Any
      // catalog already in flight belongs to the previous runtime generation.
      lease.pendingCatalog = null;
      lease.recoveryGeneration++;
    })();
    lease.pendingRecovery = pending;
    try { await pending; } finally { if (lease.pendingRecovery === pending) lease.pendingRecovery = null; }
  }
  async catalog(lease, { forceRefreshDirect = false } = {}) {
    if (!forceRefreshDirect && lease.pendingCatalog) return lease.pendingCatalog;
    const pending = (async () => {
      const policy = typeof lease.policy === 'function' ? await lease.policy() : {};
      if (policy.closed) throw fail('项目集合已停止，MCP 连接已失效。', -32000);
      const hasDirectUpstreams = Boolean(lease.directUpstreams?.hasUpstreams);
      const directSnap = hasDirectUpstreams
        ? await lease.directUpstreams.fetchServers({ forceRefresh: forceRefreshDirect })
        : { servers: [], coveredAppIds: new Set(), errors: [] };
      const servers = [...directSnap.servers];
      let apps = [];
      if (!hasDirectUpstreams || lease.directUpstreams.codexAppsFallback) {
        try {
          const codexServers = await collectMcpPages(page => this.#threadRequest(lease, 'mcpServerStatus/list', {
            threadId: lease.threadId, detail: 'full', limit: 100, ...page,
          }, 30_000));
          if (codexServers.some(s => s.name === 'codex_apps')) {
            const installed = await lease.request('app/installed', {}, 30_000, lease.abort.signal);
            if (!Array.isArray(installed?.apps)) throw fail('无法确认账号连接器授权状态。', -32000);
            apps = installed.apps;
          }
          for (const server of codexServers) servers.push(server);
        } catch (codexErr) {
          if (!directSnap.servers.length) throw codexErr;
        }
      }
      const hasAsdkApps = apps.some(app => app.enabled === true && app.callable === true && isCustomUserMcpAppId(app.id));
      const hasPersonalCustomScope = hasAsdkApps || hasDirectUpstreams;
      const choice = apps.filter(app => app.enabled === true && app.callable === true
        && (Array.isArray(policy.accountApps)
          ? policy.accountApps.includes(app.id)
          : (!hasPersonalCustomScope || policy.includeAllChatgptApps === true || isDefaultSharedAccountApp(app)
            || policy.additionalAccountApps?.includes(app.id)))).map(app => app.id);
      const { covered: coveredAppIds, byDirectSubId: matchedAppsByDirectSubId } = mapDirectDuplicateConnectors(servers, directSnap.coveredAppIds, apps);
      const { byDirectServerName } = mapDirectDuplicateServers(servers);
      const directExtra = (server) => {
        const subId = String(server.subMcpId || server.legacyAppId || `direct:${server.name}`).trim();
        return {
          matchedMcpNames: [...(byDirectServerName.get(server.name) || [])],
          matchedAppIds: [...(matchedAppsByDirectSubId.get(subId) || [])],
        };
      };
      const allowedDirectServers = servers.filter((server) => {
        if (!server || server.name === SHARED_MCP_NAME || server.isDirectUpstream !== true) return false;
        return directServerAllowedByPolicy(server, policy, directExtra(server));
      });
      const coveredServerNames = collectDirectDuplicateServerNames([
        ...allowedDirectServers,
        ...servers.filter(s => s && s.isDirectUpstream !== true),
      ]);
      const tools = new Map(), resources = new Map(), allowedServers = new Map(), subMcpsMap = new Map(), subAccountsById = new Map();
      for (const server of servers) {
        if (server.name === SHARED_MCP_NAME) continue;
        const isDirect = server.isDirectUpstream === true;
        if (!isDirect && server.name !== 'codex_apps') {
          if (coveredServerNames.has(server.name)) continue;
          if (Array.isArray(policy.mcpServers) && !policy.mcpServers.includes(server.name)) continue;
        }
        if (isDirect && !directServerAllowedByPolicy(server, policy, directExtra(server))) continue;
        allowedServers.set(server.name, server);
        for (const [name, tool] of Object.entries(server.tools || {})) {
          if (!object(tool)) continue;
          if (server.name === 'codex_apps') {
            const cid = String(tool?._meta?.connector_id || '');
            if (coveredAppIds.has(cid) || !accountToolAllowed(choice, apps, tool)) continue;
          }
          if (lease.readOnly && !isReadOnlySharedTool(name, tool)) continue;
          const exposed = sharedToolName(server.name, name);
          const subId = isDirect ? (server.subMcpId || server.name) : (server.name === 'codex_apps' ? String(tool?._meta?.connector_id || 'codex_apps') : server.name);
          const subName = isDirect ? (server.subMcpName || server.name) : (server.name === 'codex_apps' ? String(tool?._meta?.connector_name || subId) : server.name);
          const subDesc = isDirect ? (server.subMcpDescription || '') : (server.name === 'codex_apps' ? String(tool?._meta?.connector_description || '') : '');
          if (!subMcpsMap.has(subId)) {
            subMcpsMap.set(subId, { id: subId, name: subName, description: subDesc, toolCount: 0, direct: isDirect, isCustomMcp: isDirect ? server.isCustomMcp !== false : isCustomUserMcpAppId(subId), tools: [] });
          }
          const subGroup = subMcpsMap.get(subId);
          if (!subGroup.description && subDesc) subGroup.description = subDesc;
          const toolLinkAccounts = extractToolLinkAccounts(tool, tool.inputSchema);
          if (toolLinkAccounts.length > 0) {
            if (!subAccountsById.has(subId)) subAccountsById.set(subId, new Map());
            const accMap = subAccountsById.get(subId);
            for (const acc of toolLinkAccounts) {
              if (!accMap.has(acc.link_id)) accMap.set(acc.link_id, acc);
            }
          }
          subGroup.toolCount += 1;
          const origName = isDirect ? `${server.name}.${name}` : name;
          subGroup.tools.push({ name: exposed, originalName: origName });
          tools.set(exposed, { server: server.name, tool: name, origName, legacyPrefix: server.legacyPrefix || server.name, isDirectUpstream: isDirect, subMcpName: subName, subMcpDescription: subDesc, definition: {
            ...tool, name: exposed, inputSchema: tool.inputSchema || { type: 'object', properties: {} },
          } });
        }
        for (const resource of server.resources || []) {
          if (typeof resource.uri !== 'string' || (server.name === 'codex_apps' && !accountResourceAllowed(choice, apps, server, resource.uri))) continue;
          resources.set(resourceUri(server.name, resource.uri), { server: server.name, uri: resource.uri, definition: { ...omitNullFields(resource, ['description', 'title', 'mimeType', 'size', 'annotations', '_meta']), uri: resourceUri(server.name, resource.uri) } });
        }
      }
      for (const sub of subMcpsMap.values()) {
        const accMap = subAccountsById.get(sub.id);
        if (accMap && accMap.size > 0) sub.accounts = [...accMap.values()];
      }
      const subMcps = [...subMcpsMap.values()];
      if (hasPersonalCustomScope && lease.subMcpCatalog && !lease.readOnly) void syncAntigravityMcpInstructions(subMcps, tools.size);
      return { tools, resources, servers: allowedServers, apps, choice, subMcps, upstreamErrors: directSnap.errors || [] };
    })();
    if (!forceRefreshDirect) lease.pendingCatalog = pending;
    try { return await pending; } finally { if (lease.pendingCatalog === pending) lease.pendingCatalog = null; }
  }
  async dispatch(lease, method, params = {}) {
    for (let attempt = 0; ; attempt++) {
      if (lease.pendingRecovery) await lease.pendingRecovery;
      const generation = lease.recoveryGeneration;
      try { return await this.#dispatchOnce(lease, method, params); }
      catch (error) {
        if (!(error instanceof SharedMcpThreadNotLoadedError)) throw error;
        if (attempt || typeof lease.recoverThread !== 'function') throw error.cause;
        await this.#recoverThread(lease, generation);
      }
    }
  }
  async #dispatchOnce(lease, method, params = {}) {
    if (!object(params)) throw fail('Invalid MCP parameters');
    if (method === 'initialize') {
      const baseInstructions = 'Use search_tools to discover authorized tools by service or keyword, then call_tool with the exact returned name and arguments. Configured upstreams connect directly from the server, with optional ChatGPT connector fallback filtered for this conversation.';
      const instructions = lease.subMcpCatalog?.instructions
        ? `${lease.subMcpCatalog.instructions}\n\n${baseInstructions}`
        : baseInstructions;
      return { protocolVersion: versions.has(params.protocolVersion) ? params.protocolVersion : '2025-03-26',
        capabilities: { tools: {}, resources: {} }, serverInfo: { name: 'Codex Web shared MCP', version: '1.0.0', icons: getMcpServerIcons() },
        instructions };
    }
    if (method === 'ping' || method === 'server/discover') return {};
    if (method === 'resources/templates/list') return { resourceTemplates: [] };
    if (method === 'prompts/list') return { prompts: [] };
    if (!['tools/list', 'tools/call', 'resources/list', 'resources/read'].includes(method)) throw fail('Method not supported', -32601);
    if (lease.abort.signal.aborted) throw fail('任务已结束，MCP 连接已失效。', -32000);
    if (method === 'tools/list') {
      const tools = lease.scheduleCreate && !lease.readOnly && lease.writable() ? [...discoveryTools,scheduleToolForThread(lease.threadId)] : discoveryTools;
      if (!lease.subMcpCatalog?.compactBadge) return { tools };
      return {
        tools: tools.map((t) => t.name === 'search_tools'
          ? { ...t, description: `${t.description} ${lease.subMcpCatalog.compactBadge}` }
          : t),
      };
    }
    if (method === 'tools/call' && params.name === scheduleTool.name) {
      if (!lease.scheduleCreate || lease.readOnly || !lease.writable()) throw fail('当前会话不能创建定时任务。');
      const policy = await lease.policy();
      if (policy.closed || lease.abort.signal.aborted || lease.readOnly || !lease.writable()) throw fail('当前会话已停止写入。');
      const draft = await lease.scheduleCreate(params.arguments);
      return { content:[{type:'text',text:JSON.stringify(draft)}], structuredContent:draft };
    }
    // Refresh at discovery AND invocation. Removed/unchecked connectors cannot
    // be invoked using a model's cached tool name from an earlier discovery.
    const catalog = await this.catalog(lease);
    if (lease.abort.signal.aborted) throw fail('任务已结束，MCP 连接已失效。', -32000);
    if (method === 'resources/list') return { resources: [...catalog.resources.values()].map(r => r.definition) };
    if (method === 'tools/call') {
      if (!object(params.arguments)) throw fail('Tool arguments must be an object');
      if (params.name === 'search_tools') {
        const { query, limit = 5, offset = 0 } = params.arguments;
        if (typeof query !== 'string' || query.length > 500 || !Number.isSafeInteger(limit) || limit < 1 || !Number.isSafeInteger(offset) || offset < 0) throw fail('Invalid tool search');
        const terms = query.toLowerCase().split(/[\s._/-]+/).filter(Boolean);
        const matches = [...catalog.tools.values()].map(tool => {
          const name = `${tool.subMcpName || ''} ${tool.server} ${tool.tool} ${tool.definition.name}`.toLowerCase(), description = `${tool.subMcpDescription || ''} ${String(tool.definition.description || '')}`.toLowerCase();
          return { tool, score: terms.reduce((score, term) => score + (name.includes(term) ? 3 : description.includes(term) ? 1 : 0), 0) };
        }).filter(row => !terms.length || row.score > 0).sort((a, b) => b.score - a.score || a.tool.definition.name.localeCompare(b.tool.definition.name));
        const tools = matches.slice(offset, offset + limit).map(({ tool }) => {
          lease.discovered.add(tool.definition.name);
          const normalized = normalizeToolDefinition(tool.definition);
          return { ...tool.definition, annotations: normalized.annotations, server: tool.server, originalName: tool.tool };
        });
        const subMcps = (catalog.subMcps || []).map(s => ({ id: s.id, name: s.name, toolCount: s.toolCount, description: String(s.description || '').slice(0, 240), ...(Array.isArray(s.accounts) && s.accounts.length ? { accounts: s.accounts } : {}) }));
        const result = { tools, total: matches.length, nextOffset: offset + limit < matches.length ? offset + limit : null, subMcps };
        return { content: [{ type: 'text', text: JSON.stringify(result) }], structuredContent: result };
      }
      if (params.name !== 'call_tool') throw fail('Unknown shared MCP tool');
      if (!lease.writable()) throw fail('当前 Web 操作已暂停。', -32000);
      const call = params.arguments;
      const resolveTool = (cat) => {
        let found = cat.tools.get(call.name);
        if (!found && (lease.subMcpCatalog || lease.directUpstreams) && typeof call.name === 'string') {
          const normalized = call.name.replace(/[^a-zA-Z0-9_-]/g, '_');
          found = [...cat.tools.values()].find(t => {
            const candidates = [t.tool, t.origName, `${t.legacyPrefix || ''}.${t.tool}`, sharedToolName('codex_apps', `${t.legacyPrefix || ''}.${t.tool}`)].filter(Boolean);
            return candidates.some(c => c === call.name || c.replace(/[^a-zA-Z0-9_-]/g, '_') === normalized);
          });
        }
        return found;
      };
      let tool = resolveTool(catalog);
      if (!tool && lease.directUpstreams?.hasUpstreams) {
        const refreshed = await this.catalog(lease, { forceRefreshDirect: true });
        tool = resolveTool(refreshed);
      }
      if (!tool) throw fail(lease.readOnly ? '当前处于计划模式（只读），该工具不可调用或未获此会话允许。' : '该工具未获此会话允许，或账号连接器已不可用。');
      if (lease.readOnly && !isReadOnlySharedTool(tool.tool, tool.definition)) throw fail('当前处于计划模式（只读），不能调用会修改外部状态的工具。');
      if (!lease.subMcpCatalog && !lease.directUpstreams && !lease.discovered.has(call.name)) throw fail('请先用 search_tools 读取此工具的参数说明。');
      if (!object(call.arguments)) throw fail('Tool arguments must be an object');
      if (tool.isDirectUpstream && lease.directUpstreams) {
        const directRes = await lease.directUpstreams.callTool(tool.server, tool.tool, call.arguments);
        if (!Array.isArray(directRes?.content)) {
          return enrichChatgptToolResult({ content: [{ type: 'text', text: JSON.stringify(directRes ?? {}, null, 2) }], ...(object(directRes) ? { structuredContent: directRes } : {}) });
        }
        return enrichChatgptToolResult(directRes);
      }
      const result = await this.#threadRequest(lease, 'mcpServer/tool/call', { threadId: lease.threadId, server: tool.server, tool: tool.tool, arguments: call.arguments }, 600_000);
      if (!Array.isArray(result?.content)) throw fail('官方 MCP 返回格式无效。', -32000);
      // App Server's optional JSON fields can be null. MCP's wire schema uses
      // optional records instead; strict clients reject null.
      return enrichChatgptToolResult(result);
    }
    if (!lease.writable()) throw fail('当前 Web 操作已暂停。', -32000);
    let target = catalog.resources.get(params.uri);
    if (!target && typeof params.uri === 'string') {
      // A tool may return an original resource_link rather than our list URI.
      const matches = [...catalog.servers.values()].filter(server => server.name === 'codex_apps'
        ? accountResourceAllowed(catalog.choice, catalog.apps, server, params.uri)
        : (server.resources || []).some(r => r.uri === params.uri));
      if (matches.length === 1) target = { server: matches[0].name, uri: params.uri };
    }
    if (!target) throw fail('该资源未获此会话允许，或已不可用。');
    const result = await this.#threadRequest(lease, 'mcpServer/resource/read', { threadId: lease.threadId, server: target.server, uri: target.uri }, 60_000);
    if (!Array.isArray(result?.contents)) throw fail('官方 MCP 资源返回格式无效。', -32000);
    return { contents: result.contents.map(content => omitNullFields(content, ['mimeType', 'text', 'blob', '_meta'])) };
  }
  async handle(req, res) {
    const respond = (status, value) => { if (!res.destroyed) { res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(value)); } };
    const token = String(req.headers.authorization || '').replace(/^Bearer /, '');
    const lease = this.leases.get(token);
    if (req.url !== '/rpc' || req.method !== 'POST' || req.headers.origin
      || req.headers.host !== `127.0.0.1:${this.server.address()?.port}` || !lease) return respond(403, { error: 'MCP_LEASE_UNAVAILABLE' });
    if (lease.inFlight >= 16) return respond(429, { error: 'MCP_BUSY' });
    lease.inFlight++;
    let message;
    try {
      const chunks = []; let size = 0;
      for await (const chunk of req) { size += chunk.length; if (size > 8 * 1024 * 1024) throw fail('MCP request too large'); chunks.push(chunk); }
      message = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      if (!object(message) || message.jsonrpc !== '2.0' || typeof message.method !== 'string') throw fail('Invalid MCP request', -32600);
      if (message.id === undefined) return respond(202, {});
      if (!['string', 'number'].includes(typeof message.id)) throw fail('Invalid MCP request ID');
      const result = await this.dispatch(lease, message.method, message.params || {});
      respond(200, { jsonrpc: '2.0', id: message.id, result });
    } catch (error) {
      respond(200, { jsonrpc: '2.0', id: message?.id ?? null, error: { code: error.rpcCode || -32000,
        message: error.message?.replaceAll(token, '[redacted]').slice(0, 800) || 'MCP request failed' } });
    } finally { lease.inFlight--; }
  }
  close() { for (const lease of this.leases.values()) lease.abort.abort(); this.leases.clear(); this.server?.close(); this.server?.closeAllConnections(); }
}
