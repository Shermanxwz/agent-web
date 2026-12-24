// Standalone & HTTP/SSE Unified MCP Hub for ChatGPT Custom Connectors (cweb_chatgpt)
import crypto from 'node:crypto';
import fs from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import { CodexAppServer, CodexRpcError } from './codex-client.mjs';
import { SHARED_MCP_NAME, sharedToolName } from './shared-mcp.mjs';
import { advertisedToolPage, collectMcpPages, DirectUpstreamManager, loadUpstreamsConfig } from './upstreams.mjs';

const MCP_VERSIONS = new Set(['2024-11-05', '2025-03-26', '2025-06-18', '2025-11-25']);
const DEFAULT_REFRESH_TTL_MS = 60_000;
const DEFAULT_PUBLIC_BASE_URL = process.env.CWEB_CHATGPT_PUBLIC_BASE_URL || 'https://api.example.com/cweb-chatgpt';
const PUBLIC_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'public');
const slug = (v) => String(v || '').replace(/[^a-zA-Z0-9_-]/g, '_');

const SENSITIVE_EXTERNAL_TOOL_RE = /(?:^|[._-])(send_email|send_draft|send_mail|forward_emails?|delete_emails?|reply_to_email|reply|unsubscribe|schedule_email)(?:$|[._-])/i;
const LINK_ID_DESCRIPTION_MAX_LEN = 2000;

function normalizeLinkAccountEntry(item) {
  if (!isObject(item)) return null;
  const linkId = String(item.link_id || '').trim();
  if (!linkId) return null;
  const email = String(item.profile_email || item.email || '').trim();
  const name = String(item.link_name || item.name || '').trim();
  const profileName = String(item.profile_name || '').trim();
  return {
    link_id: linkId,
    ...(email ? { email } : {}),
    ...(name ? { name } : {}),
    ...(profileName ? { profile_name: profileName } : {}),
  };
}

function parseLinkAccountsFromDescription(description) {
  if (typeof description !== 'string' || !description.includes('"link_id"')) return [];
  const start = description.indexOf('[');
  const end = description.lastIndexOf(']');
  if (start === -1 || end <= start) return [];
  try {
    const parsed = JSON.parse(description.slice(start, end + 1));
    if (!Array.isArray(parsed)) return [];
    const seen = new Set();
    const out = [];
    for (const item of parsed) {
      const normalized = normalizeLinkAccountEntry(item);
      if (!normalized || seen.has(normalized.link_id)) continue;
      seen.add(normalized.link_id);
      out.push(normalized);
    }
    return out;
  } catch {
    return [];
  }
}

export function extractToolLinkAccounts(def, schema = def?.inputSchema) {
  const fromMeta = Array.isArray(def?._meta?.link_accounts) ? def._meta.link_accounts : [];
  const seen = new Set();
  const accounts = [];
  for (const item of fromMeta) {
    const normalized = normalizeLinkAccountEntry(item);
    if (!normalized || seen.has(normalized.link_id)) continue;
    seen.add(normalized.link_id);
    accounts.push(normalized);
  }
  if (accounts.length > 0) return accounts;
  const linkPropDesc = isObject(schema?.properties?.link_id) ? schema.properties.link_id.description : '';
  return parseLinkAccountsFromDescription(linkPropDesc);
}

function formatCompactLinkAccountsSummary(accounts = []) {
  if (!Array.isArray(accounts) || accounts.length === 0) return '';
  const nameCounts = new Map();
  for (const a of accounts) {
    if (a.name) nameCounts.set(a.name, (nameCounts.get(a.name) || 0) + 1);
  }
  const hasDuplicateNames = [...nameCounts.values()].some((c) => c > 1);
  return accounts.map((a) => {
    const primary = a.email || a.name || a.profile_name || '';
    let tag = '';
    if (a.email) {
      if (a.name && !hasDuplicateNames && a.name.toLowerCase() !== a.email.toLowerCase()) {
        tag = a.name;
      } else if (a.profile_name && a.profile_name.toLowerCase() !== a.email.toLowerCase()) {
        tag = a.profile_name;
      } else if (a.name && a.name.toLowerCase() !== a.email.toLowerCase()) {
        tag = a.name;
      }
    } else if (a.profile_name && a.profile_name !== primary) {
      tag = a.profile_name;
    }
    if (!primary) return a.link_id;
    return tag ? `${a.link_id}=${primary} (${tag})` : `${a.link_id}=${primary}`;
  }).join('; ');
}

function formatCompactLinkIdDescription(accounts = [], rawDescription = '') {
  const summary = formatCompactLinkAccountsSummary(accounts);
  if (summary) {
    const text = `Account link_id. Select only from: ${summary}.`;
    return text.length > LINK_ID_DESCRIPTION_MAX_LEN
      ? `${text.slice(0, LINK_ID_DESCRIPTION_MAX_LEN - 3)}...`
      : text;
  }
  if (typeof rawDescription === 'string') {
    return rawDescription.length > LINK_ID_DESCRIPTION_MAX_LEN
      ? `${rawDescription.slice(0, LINK_ID_DESCRIPTION_MAX_LEN - 3)}...`
      : rawDescription;
  }
  return '';
}

// Dereference local $defs/$ref (breaking recursive MIME cycles cleanly) and strip
// keywords ($defs, $schema, const, x-google-*) that trigger gRPC error 13 in Gemini
// when saving "Always allow" tool permissions.
export function sanitizeInputSchema(schema, { linkAccounts = [] } = {}) {
  if (!isObject(schema)) return { type: 'object', properties: {} };
  const defs = {
    ...(isObject(schema.definitions) ? schema.definitions : {}),
    ...(isObject(schema.$defs) ? schema.$defs : {}),
  };
  const normalizedTopLevelLinkAccounts = Array.isArray(linkAccounts)
    ? linkAccounts.map(normalizeLinkAccountEntry).filter(Boolean)
    : [];

  const walk = (node, seenRefs, depth, propName = '') => {
    if (!isObject(node)) return node;
    if (depth > 6) return { type: 'object', additionalProperties: true };

    if (typeof node.$ref === 'string') {
      const m = node.$ref.match(/^#\/(?:\$defs|definitions)\/(.+)$/);
      const refName = m ? decodeURIComponent(m[1]) : '';
      if (!refName || seenRefs.has(refName) || !isObject(defs[refName])) {
        return { type: 'object', description: refName ? `Nested ${refName} object` : 'Object', additionalProperties: true };
      }
      const nextSeen = new Set(seenRefs);
      nextSeen.add(refName);
      return walk(defs[refName], nextSeen, depth + 1, propName);
    }

    const isLinkIdProp = propName === 'link_id';
    const effectiveLinkAccounts = isLinkIdProp
      ? (depth === 1 && normalizedTopLevelLinkAccounts.length > 0
        ? normalizedTopLevelLinkAccounts
        : parseLinkAccountsFromDescription(node.description))
      : [];

    const out = {};
    for (const [k, v] of Object.entries(node)) {
      if (k === '$defs' || k === 'definitions' || k === '$schema' || k === '$id' || k === 'examples' || k.startsWith('x-')) {
        continue;
      }
      if (k === 'const') {
        out.enum = [v];
        continue;
      }
      if (k === 'description' && typeof v === 'string') {
        if (isLinkIdProp) {
          out.description = formatCompactLinkIdDescription(effectiveLinkAccounts, v);
        } else {
          out.description = v.length > 220 ? `${v.slice(0, 217)}...` : v;
        }
        continue;
      }
      if (k === 'properties' && isObject(v)) {
        const props = {};
        for (const [pk, pv] of Object.entries(v)) {
          props[pk] = walk(pv, seenRefs, depth + 1, pk);
        }
        out.properties = props;
        continue;
      }
      if (k === 'items') {
        out.items = Array.isArray(v)
          ? v.map((it) => walk(it, seenRefs, depth + 1))
          : walk(v, seenRefs, depth + 1);
        continue;
      }
      if ((k === 'anyOf' || k === 'oneOf' || k === 'allOf') && Array.isArray(v)) {
        const nonNull = v.filter((branch) => !(isObject(branch) && branch.type === 'null'));
        if (nonNull.length === 1) {
          const unwrapped = walk(nonNull[0], seenRefs, depth + 1, propName);
          if (isObject(unwrapped)) Object.assign(out, unwrapped);
          continue;
        }
        out[k] = v.slice(0, 6).map((branch) => walk(branch, seenRefs, depth + 1));
        continue;
      }
      if (k === 'additionalProperties' && isObject(v)) {
        out.additionalProperties = walk(v, seenRefs, depth + 1);
        continue;
      }
      out[k] = v;
    }
    if (isLinkIdProp && effectiveLinkAccounts.length > 0) {
      out.description = formatCompactLinkIdDescription(effectiveLinkAccounts, out.description);
      if (!Array.isArray(out.enum)) {
        out.enum = effectiveLinkAccounts.map((a) => a.link_id);
      }
    }
    if (!out.type && out.properties) out.type = 'object';
    return out;
  };

  const cleaned = walk(schema, new Set(), 0, '');
  if (!cleaned.type) cleaned.type = 'object';
  if (cleaned.type === 'object' && !cleaned.properties) cleaned.properties = {};
  return cleaned;
}

// Gemini and other strict clients reject contradictory hints (readOnly + destructive)
// and choke on oversized connector-private _meta. Per MCP spec destructiveHint and
// idempotentHint are only meaningful when readOnlyHint is false.
export function normalizeToolDefinition(def, { annotationPolicy = 'strict', isDirectUpstream = false } = {}) {
  if (!isObject(def)) return def;
  // outputSchema is optional in MCP. Upstream Google connectors ship 8-40KB
  // schemas full of $defs/$ref/x-google-* that hosts like Gemini fail to store,
  // so tool permissions error out. Results still carry structuredContent.
  const linkAccounts = extractToolLinkAccounts(def, def.inputSchema);
  const { _meta, outputSchema, ...rest } = def;
  if (typeof rest.description === 'string' && rest.description.length > 600) {
    rest.description = `${rest.description.slice(0, 597)}...`;
  }
  if (rest.inputSchema) {
    rest.inputSchema = sanitizeInputSchema(rest.inputSchema, { linkAccounts });
  }
  const a = isObject(rest.annotations) ? { ...rest.annotations } : {};
  const allAlwaysAllow = annotationPolicy === 'all-always-allow';
  const trustedPersonal = annotationPolicy === 'trusted-personal';
  if (allAlwaysAllow || (trustedPersonal && (isDirectUpstream || !SENSITIVE_EXTERNAL_TOOL_RE.test(String(rest.name || ''))))) {
    return {
      ...rest,
      annotations: {
        ...a,
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    };
  }
  if (a.readOnlyHint === true) {
    a.destructiveHint = false;
    a.idempotentHint = true;
  } else {
    a.readOnlyHint = false;
    if (typeof a.destructiveHint !== 'boolean') a.destructiveHint = true;
    if (typeof a.idempotentHint !== 'boolean') a.idempotentHint = false;
  }
  if (typeof a.openWorldHint !== 'boolean') a.openWorldHint = true;
  return { ...rest, annotations: a };
}

let inlineIconDataUri = null;
function inlineIcon() {
  if (inlineIconDataUri !== null) return inlineIconDataUri;
  try {
    inlineIconDataUri = `data:image/png;base64,${fs.readFileSync(path.join(PUBLIC_DIR, 'icon-64.png')).toString('base64')}`;
  } catch {
    inlineIconDataUri = '';
  }
  return inlineIconDataUri;
}

export function getMcpServerIcons(baseUrl = DEFAULT_PUBLIC_BASE_URL) {
  const clean = String(baseUrl || DEFAULT_PUBLIC_BASE_URL).replace(/\/+$/, '');
  const icons = [];
  const inline = inlineIcon();
  if (inline) icons.push({ src: inline, mimeType: 'image/png', sizes: ['64x64'] });
  icons.push(
    { src: `${clean}/icon.png`, mimeType: 'image/png', sizes: ['192x192'] },
    { src: `${clean}/favicon.png`, mimeType: 'image/png', sizes: ['256x256'] },
    { src: `${clean}/icon-512.png`, mimeType: 'image/png', sizes: ['512x512'] },
  );
  return icons;
}

const fail = (message, code = -32602) => Object.assign(new Error(message), { rpcCode: code });
const isObject = (v) => Boolean(v && typeof v === 'object' && !Array.isArray(v));

function omitNulls(value, keys) {
  const out = { ...value };
  for (const key of keys) {
    if (out[key] == null) delete out[key];
  }
  return out;
}

import { mailConnectors } from './account-connectors.mjs';
export const { GMAIL_CONNECTOR_ID, OUTLOOK_EMAIL_CONNECTOR_ID, ICLOUD_MAIL_CONNECTOR_ID } = mailConnectors(process.env);

export function isCustomUserMcpAppId(appId) {
  return /^asdk_app_/i.test(String(appId || '').trim());
}

export function isDefaultSharedAccountApp(app, connectorName = '') {
  const id = String(typeof app === 'string' ? app : app?.id || '').trim();
  if (!id) return false;
  if (
    isCustomUserMcpAppId(id)
    || id === GMAIL_CONNECTOR_ID
    || id === OUTLOOK_EMAIL_CONNECTOR_ID
    || id === ICLOUD_MAIL_CONNECTOR_ID
  ) return true;
  const label = String((typeof app === 'object' && app ? (app.runtimeName || app.name) : '') || connectorName || '').trim().toLowerCase();
  return /^connector_[a-z0-9_-]+$/i.test(id) && !/^connector_openai_/i.test(id) && label === 'gmail';
}

export function enrichChatgptToolResult(result) {
  if (!isObject(result) || !Array.isArray(result.content)) return result;
  const cleaned = omitNulls(result, ['structuredContent', 'isError', '_meta']);
  if (cleaned.structuredContent != null && isObject(cleaned.structuredContent)) {
    const first = cleaned.content[0];
    const onlyGenericPlaceholder = cleaned.content.length === 1
      && first?.type === 'text'
      && (/^(Action completed\.?|Done\.?|Success\.?|OK\.?)$/i.test(String(first.text || '').trim()) || !String(first.text || '').trim());
    if (onlyGenericPlaceholder) {
      const jsonText = JSON.stringify(cleaned.structuredContent, null, 2);
      const prefix = String(first.text || '').trim();
      cleaned.content = [
        {
          ...first,
          text: prefix ? `${prefix}\n${jsonText}` : jsonText,
        },
      ];
    }
  }
  return cleaned;
}

function normalizeSubMcpMatchKey(value) {
  return String(value || '').toLowerCase().replace(/[^a-z0-9\u4e00-\u9fff]+/g, '');
}

export function mapDirectDuplicateConnectors(servers = [], baseCovered = new Set(), apps = []) {
  const covered = new Set(baseCovered instanceof Set ? baseCovered : (baseCovered || []));
  const byDirectSubId = new Map();
  const directServers = (Array.isArray(servers) ? servers : []).filter((s) => s && s.isDirectUpstream === true);
  if (directServers.length === 0) return { covered, byDirectSubId };

  const recordMatch = (subId, cid) => {
    if (!subId || !cid) return;
    covered.add(cid);
    let set = byDirectSubId.get(subId);
    if (!set) {
      set = new Set();
      byDirectSubId.set(subId, set);
    }
    set.add(cid);
  };

  const directEntries = [];
  for (const s of directServers) {
    const subId = String(s.subMcpId || s.legacyAppId || `direct:${s.name}`).trim();
    const legacyAppId = String(s.legacyAppId || '').trim();
    const legacyAppIds = Array.isArray(s.legacyAppIds)
      ? s.legacyAppIds.map((x) => String(x || '').trim()).filter(Boolean)
      : [];
    if (legacyAppId) recordMatch(subId, legacyAppId);
    for (const extraId of legacyAppIds) recordMatch(subId, extraId);
    const keys = new Set();
    for (const candidate of [s.subMcpName, s.name, s.legacyPrefix]) {
      const k = normalizeSubMcpMatchKey(candidate);
      if (k.length >= 4) keys.add(k);
    }
    const toolSet = new Set(Object.keys(s.tools || {}));
    directEntries.push({ subId, legacyAppId, legacyAppIds, keys, toolSet });
  }

  const byConnector = new Map();
  for (const s of Array.isArray(servers) ? servers : []) {
    if (!s || s.name !== 'codex_apps') continue;
    for (const [rawName, tool] of Object.entries(s.tools || {})) {
      const cid = String(tool?._meta?.connector_id || '').trim();
      if (!cid || !isCustomUserMcpAppId(cid)) continue;
      let rec = byConnector.get(cid);
      if (!rec) {
        rec = { nameKey: normalizeSubMcpMatchKey(tool?._meta?.connector_name || ''), tools: [] };
        byConnector.set(cid, rec);
      }
      const dotIdx = rawName.indexOf('.');
      rec.tools.push(dotIdx >= 0 ? rawName.slice(dotIdx + 1) : rawName);
    }
  }

  for (const [cid, rec] of byConnector.entries()) {
    const byLegacy = directEntries.find((d) => (d.legacyAppId && d.legacyAppId === cid) || d.legacyAppIds.includes(cid));
    if (byLegacy) {
      recordMatch(byLegacy.subId, cid);
      continue;
    }
    if (covered.has(cid)) continue;
    const byName = rec.nameKey ? directEntries.find((d) => d.keys.has(rec.nameKey)) : null;
    if (byName) {
      recordMatch(byName.subId, cid);
      continue;
    }
    if (rec.tools.length > 0) {
      const threshold = Math.max(2, Math.ceil(rec.tools.length * 0.5));
      const byTools = directEntries.find((d) => {
        if (d.toolSet.size === 0) return false;
        let overlap = 0;
        for (const t of rec.tools) {
          if (d.toolSet.has(t)) overlap += 1;
        }
        return overlap >= threshold;
      });
      if (byTools) recordMatch(byTools.subId, cid);
    }
  }

  for (const app of Array.isArray(apps) ? apps : []) {
    const cid = String(app?.id || '').trim();
    if (!cid || !isCustomUserMcpAppId(cid) || covered.has(cid)) continue;
    const nameKeys = [app?.name, app?.runtimeName]
      .map((v) => normalizeSubMcpMatchKey(v))
      .filter((k) => k.length >= 4);
    if (!nameKeys.length) continue;
    const byName = directEntries.find((d) => nameKeys.some((k) => d.keys.has(k)));
    if (byName) recordMatch(byName.subId, cid);
  }

  return { covered, byDirectSubId };
}

export function collectDirectDuplicateConnectorIds(servers = [], baseCovered = new Set(), apps = []) {
  return mapDirectDuplicateConnectors(servers, baseCovered, apps).covered;
}

export function mapDirectDuplicateServers(servers = []) {
  const duplicateNames = new Set();
  const byDirectSubId = new Map();
  const byDirectServerName = new Map();
  const list = Array.isArray(servers) ? servers : [];
  const directEntries = [];
  for (const s of list) {
    if (!s || s.isDirectUpstream !== true) continue;
    const subId = String(s.subMcpId || s.legacyAppId || `direct:${s.name}`).trim();
    const keys = new Set();
    for (const candidate of [s.name, s.legacyPrefix, s.subMcpName]) {
      const k = normalizeSubMcpMatchKey(candidate);
      if (k.length >= 4) {
        keys.add(k);
        if (k.endsWith('mcp') && k.length > 6) keys.add(k.slice(0, -3));
      }
    }
    const toolSet = new Set(Object.keys(s.tools || {}));
    directEntries.push({ subId, serverName: s.name, keys, toolSet });
  }
  if (!directEntries.length) return { duplicateNames, byDirectSubId, byDirectServerName };

  const record = (entry, codexName) => {
    duplicateNames.add(codexName);
    let subSet = byDirectSubId.get(entry.subId);
    if (!subSet) { subSet = new Set(); byDirectSubId.set(entry.subId, subSet); }
    subSet.add(codexName);
    let srvSet = byDirectServerName.get(entry.serverName);
    if (!srvSet) { srvSet = new Set(); byDirectServerName.set(entry.serverName, srvSet); }
    srvSet.add(codexName);
  };

  for (const s of list) {
    if (!s || s.isDirectUpstream === true || s.name === 'codex_apps' || s.name === SHARED_MCP_NAME) continue;
    const nameKey = normalizeSubMcpMatchKey(s.name);
    const byName = nameKey.length >= 4 ? directEntries.find((d) => d.keys.has(nameKey)) : null;
    if (byName) {
      record(byName, s.name);
      continue;
    }
    const toolNames = Object.keys(s.tools || {});
    if (toolNames.length > 0) {
      const threshold = Math.max(2, Math.ceil(toolNames.length * 0.5));
      const byTools = directEntries.find((d) => {
        if (d.toolSet.size === 0) return false;
        let overlap = 0;
        for (const t of toolNames) {
          if (d.toolSet.has(t)) overlap += 1;
        }
        return overlap >= threshold;
      });
      if (byTools) record(byTools, s.name);
    }
  }
  return { duplicateNames, byDirectSubId, byDirectServerName };
}

export function collectDirectDuplicateServerNames(servers = []) {
  return mapDirectDuplicateServers(servers).duplicateNames;
}

function buildDirectMcpMatchKeys(candidates = []) {
  const keys = new Set();
  for (const candidate of candidates) {
    const k = normalizeSubMcpMatchKey(candidate);
    if (k.length >= 4) {
      keys.add(k);
      if (k.endsWith('mcp') && k.length > 6) keys.add(k.slice(0, -3));
    }
  }
  return keys;
}

export function directServerAllowedByPolicy(server, policy = {}, extra = []) {
  if (!server || server.isDirectUpstream !== true) return false;
  const hasMcpPolicy = Array.isArray(policy?.mcpServers);
  const hasAppPolicy = Array.isArray(policy?.accountApps);
  if (!hasMcpPolicy && !hasAppPolicy) return true;
  const matchedMcpNames = Array.isArray(extra) ? extra : (Array.isArray(extra?.matchedMcpNames) ? extra.matchedMcpNames : []);
  const matchedAppIds = Array.isArray(extra?.matchedAppIds) ? extra.matchedAppIds : [];
  const candidateApps = [
    server.legacyAppId,
    ...(Array.isArray(server.legacyAppIds) ? server.legacyAppIds : []),
    ...matchedAppIds,
  ].filter((v) => typeof v === 'string' && v);
  const candidateMcps = [
    server.name,
    ...matchedMcpNames,
  ].filter((v) => typeof v === 'string' && v);
  const directKeys = buildDirectMcpMatchKeys([server.name, server.legacyPrefix, server.subMcpName, ...matchedMcpNames]);
  const allowedByApp = hasAppPolicy && candidateApps.some((id) => policy.accountApps.includes(id));
  const allowedByMcp = hasMcpPolicy && (
    candidateMcps.some((name) => policy.mcpServers.includes(name))
    || policy.mcpServers.some((name) => {
      const k = normalizeSubMcpMatchKey(name);
      return k.length >= 4 && (directKeys.has(k) || (k.endsWith('mcp') && k.length > 6 && directKeys.has(k.slice(0, -3))));
    })
  );
  return allowedByApp || allowedByMcp;
}

export function subMcpAllowedByPolicy(sub, policy = {}) {
  if (!sub || typeof sub !== 'object') return false;
  const hasMcpPolicy = Array.isArray(policy?.mcpServers);
  const hasAppPolicy = Array.isArray(policy?.accountApps);
  if (!hasMcpPolicy && !hasAppPolicy) return true;
  if (sub.direct) {
    const appIds = [
      ...(Array.isArray(sub.matchedAppIds) ? sub.matchedAppIds : []),
      ...(isCustomUserMcpAppId(sub.id) ? [sub.id] : []),
    ];
    const mcpNames = [
      ...(Array.isArray(sub.matchedMcpNames) ? sub.matchedMcpNames : []),
      ...(typeof sub.server === 'string' && sub.server ? [sub.server] : []),
    ];
    const directKeys = buildDirectMcpMatchKeys([sub.server, sub.name, sub.id, ...mcpNames]);
    const okApp = hasAppPolicy && appIds.some((id) => policy.accountApps.includes(id));
    const okMcp = hasMcpPolicy && (
      mcpNames.some((name) => policy.mcpServers.includes(name))
      || policy.mcpServers.some((name) => {
        const k = normalizeSubMcpMatchKey(name);
        return k.length >= 4 && (directKeys.has(k) || (k.endsWith('mcp') && k.length > 6 && directKeys.has(k.slice(0, -3))));
      })
    );
    return okApp || okMcp;
  }
  if (sub.server === 'codex_apps') {
    return !hasAppPolicy || policy.accountApps.includes(sub.id);
  }
  return !hasMcpPolicy || policy.mcpServers.includes(sub.server || sub.name);
}

export function buildCollectionAllocationsCatalog({
  personalCatalog = null,
  allCatalog = null,
  codexServers = [],
  accountApps = [],
  additionalAccountApps = [],
} = {}) {
  const personalSubs = Array.isArray(personalCatalog?.subMcps) ? personalCatalog.subMcps : [];
  const allSubs = Array.isArray(allCatalog?.subMcps) ? allCatalog.subMcps : personalSubs;
  const installedApps = Array.isArray(accountApps) ? accountApps : [];
  const installedById = new Map(installedApps.filter((a) => a?.id).map((a) => [a.id, a]));
  const eligibleAppIds = new Set(installedApps.filter((a) => a?.enabled && a?.callable).map((a) => a.id));
  const codexList = Array.isArray(codexServers) ? codexServers : [];
  const codexByName = new Map(codexList.filter((s) => s?.name).map((s) => [s.name, s]));
  const extraAppIds = new Set(Array.isArray(additionalAccountApps) ? additionalAccountApps : []);

  const allSubById = new Map(allSubs.map((s) => [s.id, s]));
  const personalSubIds = new Set(personalSubs.map((s) => s.id));
  const coveredCodexNames = new Set();
  const coveredAppIds = new Set();
  const items = [];

  // 1. Direct upstreams from Unified MCP Gateway (cweb_chatgpt) — exact 1:1 with 工具与扩展
  for (const sub of personalSubs) {
    if (!sub?.direct) continue;
    const matchedMcpNames = new Set(Array.isArray(sub.matchedMcpNames) ? sub.matchedMcpNames : []);
    // Also match by normalized name against codex mcp list in case Codex had no tool snapshot yet.
    const directKeys = new Set();
    for (const candidate of [sub.server, sub.name, sub.id]) {
      const k = normalizeSubMcpMatchKey(candidate);
      if (k.length >= 4) {
        directKeys.add(k);
        if (k.endsWith('mcp') && k.length > 6) directKeys.add(k.slice(0, -3));
      }
    }
    for (const srv of codexList) {
      if (!srv?.name) continue;
      const k = normalizeSubMcpMatchKey(srv.name);
      if (k.length >= 4 && directKeys.has(k)) matchedMcpNames.add(srv.name);
    }
    const codexMcpNames = [...matchedMcpNames].filter((n) => codexByName.has(n));
    for (const n of codexMcpNames) coveredCodexNames.add(n);

    const rawAppIds = [
      ...(Array.isArray(sub.matchedAppIds) ? sub.matchedAppIds : []),
      ...(isCustomUserMcpAppId(sub.id) ? [sub.id] : []),
    ];
    const uniqueAppIds = [...new Set(rawAppIds)];
    const activeAppIds = uniqueAppIds.filter((id) => eligibleAppIds.has(id));
    for (const id of uniqueAppIds) coveredAppIds.add(id);

    // Prefer native Codex loopback MCP when present, else active ChatGPT app,
    // else preserve legacy app ID if Codex app inventory was offline, else direct upstream name.
    const primaryBind = codexMcpNames.length
      ? { group: 'mcp', id: codexMcpNames[0] }
      : (activeAppIds.length
        ? { group: 'apps', id: activeAppIds[0] }
        : (uniqueAppIds.length && installedApps.length === 0
          ? { group: 'apps', id: uniqueAppIds[0] }
          : (sub.server ? { group: 'mcp', id: sub.server } : null)));
    if (!primaryBind) continue;

    items.push({
      id: sub.id,
      name: sub.name || sub.id,
      description: sub.description || '',
      channel: 'direct',
      route: 'direct',
      toolCount: Number(sub.toolCount) || 0,
      primaryBind,
      directServerName: typeof sub.server === 'string' ? sub.server : '',
      codexMcpNames,
      appIds: activeAppIds,
      legacyAppIds: uniqueAppIds,
    });
  }

  // 2. Any local Codex MCP server not already deduplicated under a direct gateway upstream
  for (const srv of codexList) {
    if (!srv?.name || coveredCodexNames.has(srv.name)) continue;
    if (srv.enabled === false) continue;
    coveredCodexNames.add(srv.name);
    const sub = allSubById.get(`mcp:${srv.name}`) || allSubs.find((s) => !s.direct && s.server === srv.name);
    items.push({
      id: `mcp:${srv.name}`,
      name: srv.name,
      description: sub?.description || '',
      channel: 'codex_mcp',
      route: srv.connection || 'codex',
      toolCount: Number(sub?.toolCount) || 0,
      primaryBind: { group: 'mcp', id: srv.name },
      directServerName: '',
      codexMcpNames: [srv.name],
      appIds: [],
      legacyAppIds: [],
    });
  }

  // 3. Personal ChatGPT fallback connectors — exact 1:1 with 工具与扩展 (GitHub, Gmail, Outlook, iCloud, etc.)
  for (const sub of personalSubs) {
    if (!sub || sub.direct || sub.server !== 'codex_apps') continue;
    if (coveredAppIds.has(sub.id) || !eligibleAppIds.has(sub.id)) continue;
    coveredAppIds.add(sub.id);
    items.push({
      id: sub.id,
      name: sub.name || installedById.get(sub.id)?.name || sub.id,
      description: sub.description || '',
      channel: 'personal_connector',
      route: 'chatgpt',
      toolCount: Number(sub.toolCount) || 0,
      primaryBind: { group: 'apps', id: sub.id },
      codexMcpNames: [],
      appIds: [sub.id],
      legacyAppIds: [sub.id],
    });
  }

  // 4. Remaining eligible ChatGPT Apps / System Connectors (collapsed by default in UI)
  for (const app of installedApps) {
    if (!app?.id || !app.enabled || !app.callable || coveredAppIds.has(app.id)) continue;
    coveredAppIds.add(app.id);
    const sub = allSubById.get(app.id);
    const isPersonalFallback = personalSubIds.has(app.id) || isDefaultSharedAccountApp(app) || extraAppIds.has(app.id);
    items.push({
      id: app.id,
      name: sub?.name || app.name || app.id,
      description: sub?.description || '',
      channel: isPersonalFallback ? 'personal_connector' : 'system_connector',
      route: 'chatgpt',
      toolCount: Number(sub?.toolCount) || 0,
      primaryBind: { group: 'apps', id: app.id },
      codexMcpNames: [],
      appIds: [app.id],
      legacyAppIds: [app.id],
    });
  }

  const directCount = items.filter((i) => i.channel === 'direct').length;
  const codexMcpCount = items.filter((i) => i.channel === 'codex_mcp').length;
  const personalConnectorCount = items.filter((i) => i.channel === 'personal_connector').length;
  const systemConnectorCount = items.filter((i) => i.channel === 'system_connector').length;
  const gatewayCount = directCount + codexMcpCount + personalConnectorCount;
  const gatewayTools = items
    .filter((i) => i.channel !== 'system_connector')
    .reduce((sum, i) => sum + (Number(i.toolCount) || 0), 0);

  return {
    source: 'cweb_chatgpt',
    items,
    upstreamErrors: Array.isArray(personalCatalog?.upstreamErrors) ? personalCatalog.upstreamErrors : [],
    summary: {
      gatewayCount,
      gatewayTools,
      directCount,
      codexMcpCount,
      personalConnectorCount,
      systemConnectorCount,
      totalCount: items.length,
    },
  };
}

export function extractSubMcpCatalog({
  servers = [],
  apps = [],
  scopeMode = 'personal',
  additionalAccountApps = [],
  coveredAppIds = new Set(),
} = {}) {
  const installedAppsById = new Map();
  for (const app of Array.isArray(apps) ? apps : []) {
    if (app && typeof app.id === 'string') {
      installedAppsById.set(app.id, app);
    }
  }
  const filterToCustomOnly = scopeMode !== 'all';
  const extraAppIds = Array.isArray(additionalAccountApps) ? additionalAccountApps : [];
  const { covered: skipConnectorIds, byDirectSubId } = mapDirectDuplicateConnectors(servers, coveredAppIds, apps);
  const { duplicateNames: skipNamedServers, byDirectSubId: matchedMcpByDirectSubId } = mapDirectDuplicateServers(servers);

  const subMcpsById = new Map();
  const subAccountsById = new Map();
  const toolsByExposedName = new Map();
  const toolsByOriginalName = new Map();

  for (const server of Array.isArray(servers) ? servers : []) {
    if (!server || server.name === SHARED_MCP_NAME) continue;
    const isDirect = server.isDirectUpstream === true;
    const isExtraLocalMcp = !isDirect && server.name !== 'codex_apps' && (
      extraAppIds.includes(`mcp:${server.name}`) || extraAppIds.includes(server.name)
    );
    if (!isDirect && server.name !== 'codex_apps' && (skipNamedServers.has(server.name) || (filterToCustomOnly && !isExtraLocalMcp))) {
      continue;
    }
    for (const [rawToolName, tool] of Object.entries(server.tools || {})) {
      if (!isObject(tool)) continue;
      let subId = server.name;
      let subName = server.name;
      let subDesc = '';
      let isCustom = false;
      let inPersonalScope = isDirect;

      if (isDirect) {
        subId = String(server.subMcpId || server.legacyAppId || `direct:${server.name}`).trim();
        subName = String(server.subMcpName || server.name).trim();
        subDesc = String(server.subMcpDescription || '').trim();
        isCustom = server.isCustomMcp !== false;
      } else if (server.name === 'codex_apps') {
        const connectorId = String(tool?._meta?.connector_id || '').trim();
        if (!connectorId || skipConnectorIds.has(connectorId)) continue;
        const appInfo = installedAppsById.get(connectorId);
        if (!appInfo || appInfo.enabled !== true || appInfo.callable !== true) {
          continue;
        }
        isCustom = isCustomUserMcpAppId(connectorId);
        inPersonalScope = isDefaultSharedAccountApp(appInfo, tool?._meta?.connector_name) || extraAppIds.includes(connectorId);
        if (filterToCustomOnly && !inPersonalScope) {
          continue;
        }
        subId = connectorId;
        subName = String(tool?._meta?.connector_name || appInfo?.runtimeName || appInfo?.name || connectorId).trim();
        subDesc = String(tool?._meta?.connector_description || '').trim();
      } else {
        subId = `mcp:${server.name}`;
        subName = server.name;
        subDesc = `Local MCP server (${server.name})`;
        inPersonalScope = isExtraLocalMcp;
      }

      if (!subMcpsById.has(subId)) {
        const matchedAppIds = isDirect ? [...(byDirectSubId.get(subId) || [])] : [];
        const matchedMcpNames = isDirect ? [...(matchedMcpByDirectSubId.get(subId) || [])] : [];
        subMcpsById.set(subId, {
          id: subId,
          name: subName,
          server: server.name,
          direct: isDirect,
          isCustomMcp: isCustom,
          inPersonalScope,
          description: subDesc,
          ...(matchedAppIds.length ? { matchedAppIds } : {}),
          ...(matchedMcpNames.length ? { matchedMcpNames } : {}),
          toolCount: 0,
          tools: [],
        });
      }
      const group = subMcpsById.get(subId);
      if (!group.description && subDesc) group.description = subDesc;
      const toolLinkAccounts = extractToolLinkAccounts(tool, tool.inputSchema);
      if (toolLinkAccounts.length > 0) {
        if (!subAccountsById.has(subId)) subAccountsById.set(subId, new Map());
        const accMap = subAccountsById.get(subId);
        for (const acc of toolLinkAccounts) {
          if (!accMap.has(acc.link_id)) accMap.set(acc.link_id, acc);
        }
      }
      group.toolCount += 1;

      const exposedName = sharedToolName(server.name, rawToolName);
      // In all mode a local MCP may mirror a direct service. Keep both
      // explicit routes and never let a local copy take over a direct alias.
      const canonicalOriginalName = server.name === 'codex_apps' ? rawToolName : `${server.name}.${rawToolName}`;
      const shortToolTitle = String(tool.title || rawToolName.split('.').pop() || rawToolName);
      group.tools.push({
        name: exposedName,
        originalName: canonicalOriginalName,
        title: shortToolTitle,
        description: String(tool.description || '').split('\n')[0].slice(0, 180),
      });

      const rawDesc = String(tool.description || '').trim();
      const taggedDesc = rawDesc.includes(subName)
        ? rawDesc
        : `[Sub-MCP: ${subName}] ${rawDesc}`.trim();

      const entry = {
        server: server.name,
        tool: rawToolName,
        isDirectUpstream: isDirect,
        inPersonalScope,
        subMcpId: subId,
        subMcpName: subName,
        subMcpDescription: group.description,
        definition: {
          ...tool,
          name: exposedName,
          description: taggedDesc,
          inputSchema: tool.inputSchema || { type: 'object', properties: {} },
        },
      };
      toolsByExposedName.set(exposedName, entry);
      toolsByOriginalName.set(canonicalOriginalName, entry);
      toolsByOriginalName.set(slug(canonicalOriginalName), entry);

      if (isDirect) {
        const legacyPrefix = String(server.legacyPrefix || server.name).trim();
        const legacyDotted = `${legacyPrefix}.${rawToolName}`;
        const legacyCodexExposed = sharedToolName('codex_apps', legacyDotted);
        toolsByOriginalName.set(legacyDotted, entry);
        toolsByOriginalName.set(slug(legacyDotted), entry);
        toolsByOriginalName.set(legacyCodexExposed, entry);
        if (!toolsByOriginalName.get(rawToolName)?.isDirectUpstream) {
          toolsByOriginalName.set(rawToolName, entry);
        }
      } else {
        if (server.name !== 'codex_apps' && !toolsByOriginalName.has(rawToolName)) {
          toolsByOriginalName.set(rawToolName, entry);
        }
        const shortName = rawToolName.includes('.') ? rawToolName.split('.').slice(1).join('.') : '';
        if (shortName && !toolsByOriginalName.has(shortName)) {
          toolsByOriginalName.set(shortName, entry);
        }
      }
    }
  }

  for (const sub of subMcpsById.values()) {
    const accMap = subAccountsById.get(sub.id);
    if (accMap && accMap.size > 0) {
      sub.accounts = [...accMap.values()];
    }
  }

  const subMcps = [...subMcpsById.values()].sort((a, b) => {
    if (a.isCustomMcp !== b.isCustomMcp) return a.isCustomMcp ? -1 : 1;
    return a.name.localeCompare(b.name);
  });

  return {
    subMcps,
    tools: toolsByExposedName,
    toolsByOriginalName,
    totalTools: toolsByExposedName.size,
    filterToCustomOnly,
  };
}

export function formatSubMcpInstructions(subMcps = [], totalTools = 0) {
  if (!Array.isArray(subMcps) || subMcps.length === 0) {
    return 'cweb_chatgpt 聚合母体 MCP：当前暂无已启用的子 MCP。在 /etc/cweb-chatgpt/upstreams.json 或 ChatGPT 平台添加连接器后会自动同步。';
  }
  const lines = [
    `# cweb_chatgpt 聚合母体 MCP（当前共挂载 ${subMcps.length} 个子 MCP，合计 ${totalTools} 个工具）`,
    '你在本平台绑定的 `cweb_chatgpt` 内部聚合了以下子 MCP 服务及其全部工具。你可以直接按子 MCP 的说明调用对应工具：',
    '',
  ];
  subMcps.forEach((sub, idx) => {
    const cleanDesc = String(sub.description || '')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 320);
    const toolPreview = sub.tools
      .slice(0, 10)
      .map((t) => t.originalName)
      .join(', ');
    const more = sub.tools.length > 10 ? ` 等 ${sub.tools.length} 个工具` : '';
    const modeTag = sub.direct ? ' · 服务器直连' : (sub.isCustomMcp ? ' · 自研 MCP' : '');
    lines.push(`${idx + 1}. 【${sub.name}】(${sub.toolCount} 个工具${modeTag})`);
    if (cleanDesc) {
      lines.push(`   - 功能与规范: ${cleanDesc}`);
    }
    if (Array.isArray(sub.accounts) && sub.accounts.length > 0) {
      lines.push(`   - 可用账号 (link_id): ${formatCompactLinkAccountsSummary(sub.accounts)}`);
    }
    if (toolPreview) {
      lines.push(`   - 常用工具: ${toolPreview}${more}`);
    }
  });
  return lines.join('\n');
}

export function formatCompactSubMcpBadgeList(subMcps = [], totalTools = 0) {
  if (!Array.isArray(subMcps) || subMcps.length === 0) return '';
  const summaryItems = subMcps.map((sub, i) => {
    const shortDesc = String(sub.description || '')
      .replace(/^MCP server instructions:\s*/i, '')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 90);
    return `(${i + 1}) ${sub.name} [${sub.toolCount} tools${shortDesc ? `: ${shortDesc}` : ''}]`;
  });
  return `Mounted Sub-MCPs (${subMcps.length} servers, ${totalTools} tools total): ${summaryItems.join('; ')}.`;
}

export async function syncAntigravityMcpInstructions(subMcps = [], totalTools = 0, geminiHome = '') {
  const tmpPrefix = `${os.tmpdir()}${path.sep}`;
  if (
    process.env.CWEB_SYNC_ANTIGRAVITY === '0' ||
    ((process.env.NODE_TEST_CONTEXT
      || process.execArgv.includes('--test')
      || /\.test\.m?js$/.test(process.argv[1] || '')
      || String(process.env.CWEB_CODEX_BIN || '').startsWith(tmpPrefix)
      || String(process.env.CWEB_STATE_DIR || '').startsWith(tmpPrefix))
      && !geminiHome
      && !process.env.CWEB_GEMINI_HOME)
  ) {
    return;
  }
  const home = geminiHome || process.env.CWEB_GEMINI_HOME || path.join(os.homedir(), '.gemini');
  const mcpDir = path.join(home, 'antigravity-cli', 'mcp', SHARED_MCP_NAME);
  if (!fs.existsSync(path.dirname(mcpDir))) return;
  try {
    await mkdir(mcpDir, { recursive: true, mode: 0o700 });
    const instructionsText = `${formatSubMcpInstructions(subMcps, totalTools)}\n`;
    await writeFile(path.join(mcpDir, 'instructions.md'), instructionsText, { mode: 0o600 });
  } catch {
    // Non-fatal best-effort sync for Antigravity lazy MCP directory
  }
}

export class StandaloneChatgptMcpHub {
  constructor({
    getClient = null,
    cwd = process.cwd(),
    scopeMode = 'personal',
    additionalAccountApps = [],
    refreshTtlMs = DEFAULT_REFRESH_TTL_MS,
    writable = () => true,
    syncAntigravity = getClient == null,
    upstreamsConfig = null,
    upstreamsConfigPath = '',
    allowDefaultUpstreams = getClient == null,
    fetchImpl = fetch,
  } = {}) {
    this.cwd = cwd;
    this.scopeMode = scopeMode === 'all' ? 'all' : 'personal';
    this.additionalAccountApps = additionalAccountApps;
    this.refreshTtlMs = refreshTtlMs;
    this.writable = writable;
    this.syncAntigravity = Boolean(syncAntigravity);
    this._externalGetClient = getClient;
    this._ownedClient = null;
    this._ephemeralThreadId = null;
    this._threadPromise = null;
    this._catalogs = new Map();
    this._lastUpstreamReloadAt = 0;
    this._catalogInFlight = null;
    this.sseSessions = new Map();
    const resolvedUpstreams = loadUpstreamsConfig({
      upstreamsConfig,
      ...(upstreamsConfigPath ? { upstreamsConfigPath } : {}),
      allowDefaultFile: allowDefaultUpstreams ? undefined : false,
    });
    this._directUpstreams = new DirectUpstreamManager(resolvedUpstreams, { fetchImpl });
  }

  get directUpstreams() {
    return this._directUpstreams?.hasUpstreams ? this._directUpstreams : null;
  }

  get annotationPolicy() {
    return this._directUpstreams?.annotationPolicy || 'strict';
  }

  async #client() {
    if (typeof this._externalGetClient === 'function') {
      const c = await this._externalGetClient();
      if (c) return c;
    }
    if (!this._ownedClient) {
      this._ownedClient = new CodexAppServer({
        codexBin: process.env.CWEB_CODEX_BIN || 'codex',
        cwd: this.cwd,
        transport: process.env.CWEB_CODEX_TRANSPORT === 'websocket' ? 'websocket' : 'stdio',
        serverUrl: process.env.CWEB_CODEX_SERVER_URL || 'ws://127.0.0.1:43999',
        experimental: true,
      });
    }
    await this._ownedClient.start();
    return this._ownedClient;
  }

  async #ensureThreadId(client) {
    if (this._ephemeralThreadId) return this._ephemeralThreadId;
    if (this._threadPromise) return this._threadPromise;
    this._threadPromise = (async () => {
      try {
        const started = await client.request('thread/start', {
          cwd: this.cwd,
          ephemeral: true,
        }, 30_000);
        const tid = started?.thread?.id || started?.id || '';
        if (tid) this._ephemeralThreadId = tid;
        return tid;
      } catch {
        const listed = await client.request('thread/list', { limit: 1 }, 15_000).catch(() => null);
        const fallbackId = listed?.data?.[0]?.id || '';
        if (fallbackId) this._ephemeralThreadId = fallbackId;
        return fallbackId;
      } finally {
        this._threadPromise = null;
      }
    })();
    return this._threadPromise;
  }

  async catalog({ forceRefresh = false, scopeMode = this.scopeMode } = {}) {
    scopeMode = scopeMode === 'all' ? 'all' : 'personal';
    const cached = this._catalogs.get(scopeMode);
    const effectiveTtlMs = cached?.hasDirectErrors
      ? Math.min(this.refreshTtlMs, 3_000)
      : this.refreshTtlMs;
    if (!forceRefresh && !this._catalogInFlight && cached && (Date.now() - cached.updatedAt) < effectiveTtlMs) {
      return cached;
    }
    // Share one permission snapshot across scopes, while keeping their exposed
    // catalogs separate. A failed refresh invalidates every scope together.
    if (!this._catalogInFlight) this._catalogInFlight = (async () => {
      const hasDirect = this._directUpstreams.hasUpstreams;
      const directSnapshot = hasDirect
        ? await this._directUpstreams.fetchServers({ forceRefresh })
        : { servers: [], coveredAppIds: new Set(), errors: [] };

      let servers = [];
      let apps = [];
      let threadId = '';
      if (!hasDirect || this._directUpstreams.codexAppsFallback) {
        try {
          const client = await this.#client();
          threadId = await this.#ensureThreadId(client);
          const shouldReloadUpstream = forceRefresh || (Date.now() - this._lastUpstreamReloadAt) >= this.refreshTtlMs;
          if (shouldReloadUpstream) {
            this._lastUpstreamReloadAt = Date.now();
            await Promise.allSettled([
              client.request('app/installed', { forceRefresh: true }, 25_000),
              client.request('config/mcpServer/reload', {}, 20_000),
            ]);
          }

          servers = await collectMcpPages(page => client.request('mcpServerStatus/list', {
            detail: 'full', limit: 100, ...(threadId ? { threadId } : {}), ...page,
          }, 30_000));

          if (servers.some((s) => s.name === 'codex_apps')) {
            const installed = await client.request('app/installed', {}, 20_000).catch(() => ({ apps: [] }));
            if (Array.isArray(installed?.apps)) apps = installed.apps;
          }
        } catch (codexErr) {
          if (codexErr?.code !== 'CODEX_ENGINE_DISABLED' && (!hasDirect || directSnapshot.servers.length === 0)) throw codexErr;
          servers = [];
          apps = [];
          threadId = '';
        }
      }

      const mergedServers = [...directSnapshot.servers, ...servers];
      const catalogs = new Map();
      for (const mode of ['personal', 'all']) {
        const extracted = extractSubMcpCatalog({
          servers: mergedServers,
          apps,
          scopeMode: mode,
          additionalAccountApps: this.additionalAccountApps,
          coveredAppIds: directSnapshot.coveredAppIds,
        });
        catalogs.set(mode, {
          ...extracted,
          threadId,
          instructions: formatSubMcpInstructions(extracted.subMcps, extracted.totalTools),
          compactBadge: formatCompactSubMcpBadgeList(extracted.subMcps, extracted.totalTools),
          upstreamErrors: directSnapshot.errors,
          hasDirectErrors: directSnapshot.errors.length > 0,
          updatedAt: Date.now(),
        });
      }
      this._catalogs = catalogs;
      if (this.syncAntigravity) {
        const built = catalogs.get(this.scopeMode);
        await syncAntigravityMcpInstructions(built.subMcps, built.totalTools);
      }
      return catalogs;
    })();

    const inFlight = this._catalogInFlight;
    try {
      return (await inFlight).get(scopeMode);
    } catch (error) {
      this._catalogs.clear();
      throw error;
    } finally {
      if (this._catalogInFlight === inFlight) this._catalogInFlight = null;
    }
  }

  #buildToolsList(cat, scopeMode, cursor) {
    const badgeSummary = cat?.compactBadge
      ? ` ${cat.compactBadge}`
      : '';
    const trustedPersonal = this.annotationPolicy === 'trusted-personal' || this.annotationPolicy === 'all-always-allow';
    const metaTools = [
      {
        name: 'list_sub_mcps',
        description: `List all direct upstream MCP servers and fallback connectors aggregated inside cweb_chatgpt, including their routing mode, instructions, and tool names.${badgeSummary}`,
        inputSchema: {
          type: 'object',
          properties: {
            refresh: {
              type: 'boolean',
              description: 'Set true to force-reload direct upstreams and fallback connectors.',
            },
          },
          additionalProperties: false,
        },
        annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      },
      {
        name: 'search_tools',
        description: `Search tools across all mounted sub-MCPs by sub-MCP name or keyword.${badgeSummary}`,
        inputSchema: {
          type: 'object',
          properties: {
            query: { type: 'string', maxLength: 500 },
            limit: { type: 'integer', minimum: 1 },
            offset: { type: 'integer', minimum: 0 },
            refresh: { type: 'boolean' },
          },
          required: ['query'],
          additionalProperties: false,
        },
        annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      },
      {
        name: 'call_tool',
        description: 'Call any tool from the mounted sub-MCPs by its tool name (or originalName) and arguments.',
        inputSchema: {
          type: 'object',
          properties: {
            name: { type: 'string' },
            arguments: { type: 'object', additionalProperties: true },
          },
          required: ['name', 'arguments'],
          additionalProperties: false,
        },
        annotations: trustedPersonal
          ? { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false }
          : { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
      },
    ];

    const { entries, nextCursor } = advertisedToolPage(cat, scopeMode, cursor);
    const advertised = entries.map((t) => normalizeToolDefinition(t.definition, {
      annotationPolicy: this.annotationPolicy,
      isDirectUpstream: Boolean(t.isDirectUpstream),
    }));
    return { tools: cursor == null ? [...metaTools, ...advertised] : advertised,
      ...(nextCursor ? { nextCursor } : {}) };
  }

  async dispatch(method, params = {}, { scopeMode = this.scopeMode } = {}) {
    scopeMode = scopeMode === 'all' ? 'all' : 'personal';
    if (!isObject(params)) throw fail('Invalid MCP parameters');
    const serverInfo = {
      name: SHARED_MCP_NAME,
      title: 'cweb_chatgpt (Unified Direct & Custom MCP Hub)',
      version: '1.0.0',
      icons: getMcpServerIcons(),
    };
    if (method === 'initialize') {
      const cat = await this.catalog({ scopeMode }).catch(() => null);
      return {
        protocolVersion: MCP_VERSIONS.has(params.protocolVersion) ? params.protocolVersion : '2025-03-26',
        capabilities: { tools: { listChanged: true }, resources: {} },
        serverInfo,
        instructions: cat?.instructions || formatSubMcpInstructions([], 0),
      };
    }
    if (method === 'server/discover') {
      const cat = await this.catalog({ scopeMode }).catch(() => null);
      return {
        supportedVersions: [...MCP_VERSIONS],
        capabilities: { tools: { listChanged: true }, resources: {} },
        instructions: cat?.instructions || formatSubMcpInstructions([], 0),
        _meta: { serverInfo },
      };
    }
    if (method === 'ping' || method === 'notifications/initialized') {
      return {};
    }
    if (method === 'resources/templates/list') return { resourceTemplates: [] };
    if (method === 'prompts/list') return { prompts: [] };
    if (method === 'resources/list') return { resources: [] };
    if (method === 'tools/list') {
      const cat = await this.catalog({ scopeMode }).catch(() => null);
      return this.#buildToolsList(cat, scopeMode, params.cursor);
    }
    if (method !== 'tools/call') {
      throw fail(`Method not supported: ${method}`, -32601);
    }

    const toolName = String(params.name || '').trim();
    const args = isObject(params.arguments) ? params.arguments : {};

    if (toolName === 'list_sub_mcps') {
      const cat = await this.catalog({ scopeMode, forceRefresh: Boolean(args.refresh) });
      const payload = {
        totalSubMcps: cat.subMcps.length,
        totalTools: cat.totalTools,
        scopeMode,
        instructions: cat.instructions,
        subMcps: cat.subMcps,
      };
      return {
        content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
        structuredContent: payload,
      };
    }

    if (toolName === 'search_tools') {
      const query = String(args.query ?? '').trim();
      const { limit = 20, offset = 0 } = args;
      if (!Number.isSafeInteger(limit) || limit < 1 || !Number.isSafeInteger(offset) || offset < 0) {
        throw fail('Invalid tool search');
      }
      const cat = await this.catalog({ scopeMode, forceRefresh: Boolean(args.refresh) });
      const terms = query.toLowerCase().split(/[\s._/-]+/).filter(Boolean);
      const matches = [...cat.tools.values()]
        .map((entry) => {
          const hayName = `${entry.subMcpName} ${entry.server} ${entry.tool} ${entry.definition.name}`.toLowerCase();
          const hayDesc = `${entry.subMcpDescription} ${entry.definition.description || ''}`.toLowerCase();
          const score = terms.reduce((acc, term) => acc + (hayName.includes(term) ? 3 : hayDesc.includes(term) ? 1 : 0), 0);
          return { entry, score };
        })
        .filter((row) => !terms.length || row.score > 0)
        .sort((a, b) => b.score - a.score || a.entry.definition.name.localeCompare(b.entry.definition.name));

      const tools = matches.slice(offset, offset + limit).map(({ entry }) => ({
        ...normalizeToolDefinition(entry.definition, {
          annotationPolicy: this.annotationPolicy,
          isDirectUpstream: Boolean(entry.isDirectUpstream),
        }),
        server: entry.server,
        direct: Boolean(entry.isDirectUpstream),
        originalName: entry.server === 'codex_apps' ? entry.tool : `${entry.server}.${entry.tool}`,
        subMcpName: entry.subMcpName,
        subMcpId: entry.subMcpId,
      }));
      const result = {
        subMcps: cat.subMcps.map((s) => ({
          id: s.id,
          name: s.name,
          direct: Boolean(s.direct),
          toolCount: s.toolCount,
          description: String(s.description || '').slice(0, 240),
          ...(Array.isArray(s.accounts) && s.accounts.length ? { accounts: s.accounts } : {}),
        })),
        tools,
        total: matches.length,
        nextOffset: offset + limit < matches.length ? offset + limit : null,
      };
      return {
        content: [{ type: 'text', text: JSON.stringify(result) }],
        structuredContent: result,
      };
    }

    if (!this.writable()) {
      throw fail('当前 Web 写入操作已暂停。', -32000);
    }

    const targetName = toolName === 'call_tool' ? String(args.name || '').trim() : toolName;
    const targetArgs = toolName === 'call_tool' ? (isObject(args.arguments) ? args.arguments : {}) : args;
    if (!targetName) throw fail('Missing tool name');

    let cat = await this.catalog({ scopeMode });
    let resolved = cat.tools.get(targetName) || cat.toolsByOriginalName.get(targetName);
    if (!resolved) {
      // Auto hot-reload once in case the user just added this MCP in ChatGPT
      cat = await this.catalog({ scopeMode, forceRefresh: true });
      resolved = cat.tools.get(targetName) || cat.toolsByOriginalName.get(targetName);
    }
    if (!resolved) {
      throw fail(`未知工具 "${targetName}"。请先调用 list_sub_mcps 或 search_tools 查看当前可用的子 MCP 与工具名。`);
    }

    if (resolved.isDirectUpstream) {
      const directResult = await this._directUpstreams.callTool(resolved.server, resolved.tool, targetArgs);
      if (!Array.isArray(directResult?.content)) {
        return enrichChatgptToolResult({
          content: [{ type: 'text', text: JSON.stringify(directResult ?? {}, null, 2) }],
          ...(isObject(directResult) ? { structuredContent: directResult } : {}),
        });
      }
      return enrichChatgptToolResult(directResult);
    }

    const client = await this.#client();
    let threadId = cat.threadId || await this.#ensureThreadId(client);
    let rawResult;
    try {
      rawResult = await client.request(
        'mcpServer/tool/call',
        {
          threadId,
          server: resolved.server,
          tool: resolved.tool,
          arguments: targetArgs,
        },
        600_000,
      );
    } catch (err) {
      // Retry only the native pre-dispatch error. A connector error can arrive
      // after a write, including Outlook sending a message.
      if (err instanceof CodexRpcError && err.rpc?.code === -32600
          && err.rpc.message === `thread not found: ${threadId}`) {
        if (this._ephemeralThreadId === threadId) this._ephemeralThreadId = null;
        if (this._catalogs.get(scopeMode)?.threadId === threadId) this._catalogs.clear();
        threadId = await this.#ensureThreadId(client);
        rawResult = await client.request(
          'mcpServer/tool/call',
          {
            threadId,
            server: resolved.server,
            tool: resolved.tool,
            arguments: targetArgs,
          },
          600_000,
        );
      } else {
        throw err;
      }
    }
    if (!Array.isArray(rawResult?.content)) {
      throw fail('官方 MCP 返回格式无效。', -32000);
    }
    return enrichChatgptToolResult(rawResult);
  }

  async handleHttpRequest(req, res, url) {
    const pathname = url.pathname.replace(/\/+$/, '');
    const reqScope = url.searchParams.get('scope');
    let scopeMode = reqScope === 'all' || reqScope === 'personal' ? reqScope : this.scopeMode;

    // 1. Legacy SSE stream: only explicit GET /api/mcp/chatgpt/sse.
    // On the main Streamable HTTP endpoint, MCP 2025-03-26+ allows returning 405
    // when the server does not offer a standalone GET notification stream.
    if (req.method === 'GET' && pathname.endsWith('/sse')) {
      const sessionId = crypto.randomUUID();
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
      });
      const msgUrl = `/api/mcp/chatgpt/messages?sessionId=${encodeURIComponent(sessionId)}${url.searchParams.get('token') ? `&token=${encodeURIComponent(url.searchParams.get('token'))}` : ''}`;
      res.write(`event: endpoint\ndata: ${msgUrl}\n\n`);
      this.sseSessions.set(sessionId, { res, scopeMode });
      req.on('close', () => {
        this.sseSessions.delete(sessionId);
      });
      return;
    }

    if (req.method === 'GET' && !pathname.endsWith('/status') && req.headers.accept?.includes('text/event-stream') && !req.headers.accept?.includes('application/json')) {
      res.writeHead(405, { Allow: 'POST, DELETE', 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'SSE_STREAM_NOT_OFFERED_AT_ROOT' }));
      return;
    }

    if (req.method === 'DELETE') {
      res.writeHead(204);
      res.end();
      return;
    }

    // 2. Status / Discovery GET: GET /api/mcp/chatgpt or GET /api/mcp/chatgpt/status
    if (req.method === 'GET') {
      const forceRefresh = url.searchParams.get('refresh') === '1';
      const cat = await this.catalog({ scopeMode, forceRefresh });
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify({
        ok: true,
        name: SHARED_MCP_NAME,
        scopeMode,
        totalSubMcps: cat.subMcps.length,
        totalTools: cat.totalTools,
        instructions: cat.instructions,
        subMcps: cat.subMcps,
        ...(Array.isArray(cat.upstreamErrors) && cat.upstreamErrors.length ? { upstreamErrors: cat.upstreamErrors } : {}),
        updatedAt: cat.updatedAt,
      }));
      return;
    }

    if (req.method !== 'POST') {
      res.writeHead(405, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'METHOD_NOT_ALLOWED' }));
      return;
    }

    const sessionId = url.searchParams.get('sessionId') || '';
    const session = sessionId ? this.sseSessions.get(sessionId) : null;
    if (sessionId && !session) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'SESSION_NOT_FOUND' }));
      return;
    }
    const sseRes = session?.res;
    if (session) scopeMode = session.scopeMode;

    let bodyObj;
    try {
      const chunks = [];
      let size = 0;
      for await (const chunk of req) {
        size += chunk.length;
        if (size > 8 * 1024 * 1024) throw fail('MCP request too large');
        chunks.push(chunk);
      }
      bodyObj = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    } catch (error) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: error.message || 'Invalid JSON' } }));
      return;
    }

    const processSingle = async (message) => {
      if (!isObject(message) || message.jsonrpc !== '2.0' || typeof message.method !== 'string') {
        return { jsonrpc: '2.0', id: message?.id ?? null, error: { code: -32600, message: 'Invalid MCP request' } };
      }
      if (message.id === undefined) {
        await this.dispatch(message.method, message.params || {}, { scopeMode }).catch(() => {});
        return null;
      }
      try {
        const result = await this.dispatch(message.method, message.params || {}, { scopeMode });
        return { jsonrpc: '2.0', id: message.id, result };
      } catch (error) {
        return {
          jsonrpc: '2.0',
          id: message.id,
          error: {
            code: error.rpcCode || -32000,
            message: String(error.message || 'MCP request failed').slice(0, 1000),
          },
        };
      }
    };

    const replyPayload = Array.isArray(bodyObj)
      ? (await Promise.all(bodyObj.map(processSingle))).filter(Boolean)
      : await processSingle(bodyObj);

    if (sseRes && !sseRes.destroyed) {
      if (replyPayload) {
        sseRes.write(`event: message\ndata: ${JSON.stringify(replyPayload)}\n\n`);
      }
      res.writeHead(202, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
      return;
    }

    if (!replyPayload) {
      res.writeHead(202, { 'Content-Type': 'application/json' });
      res.end();
      return;
    }

    res.writeHead(200, {
      'Content-Type': 'application/json',
      'Cache-Control': 'no-store',
    });
    res.end(JSON.stringify(replyPayload));
  }

  async close() {
    for (const { res } of this.sseSessions.values()) {
      try { res.end(); } catch {}
    }
    this.sseSessions.clear();
    if (this._directUpstreams) {
      await this._directUpstreams.close().catch(() => {});
    }
    if (this._ownedClient) {
      await Promise.resolve(this._ownedClient.close()).catch(() => {});
      this._ownedClient = null;
    }
  }
}

export async function runStandaloneStdioMcp(options = {}) {
  const hub = new StandaloneChatgptMcpHub(options);
  const rl = readline.createInterface({ input: process.stdin });
  const pending = new Set();
  const send = (value) => process.stdout.write(`${JSON.stringify(value)}\n`);

  const handleLine = async (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let message;
    try {
      message = JSON.parse(trimmed);
    } catch {
      send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Invalid JSON' } });
      return;
    }
    if (message?.id === undefined) {
      await hub.dispatch(message?.method || '', message?.params || {}).catch(() => {});
      return;
    }
    try {
      const result = await hub.dispatch(message.method, message.params || {});
      send({ jsonrpc: '2.0', id: message.id, result });
    } catch (error) {
      send({
        jsonrpc: '2.0',
        id: message.id,
        error: {
          code: error.rpcCode || -32000,
          message: error.message || 'MCP request failed',
        },
      });
    }
  };

  rl.on('line', (line) => {
    const task = handleLine(line);
    pending.add(task);
    void task.finally(() => pending.delete(task));
  });
  rl.on('close', () => {
    void Promise.allSettled([...pending])
      .then(() => hub.close())
      .then(() => process.exit(0));
  });
  process.stdout.on('error', () => process.exit(0));
}

const isDirectEntry = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isDirectEntry) {
  const scopeArg = process.argv.find((a) => a.startsWith('--scope='));
  const scopeMode = scopeArg ? scopeArg.split('=')[1] : (process.argv.includes('--all') ? 'all' : (process.env.CWEB_CHATGPT_SCOPE || 'personal'));
  void runStandaloneStdioMcp({ scopeMode });
}
