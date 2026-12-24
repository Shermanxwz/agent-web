import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { sanitizedCodexEnv } from './codex-client.mjs';

const REQUIRED_SCHEMA_FILES = ['ClientRequest.json', 'ClientNotification.json', 'ServerRequest.json', 'ServerNotification.json'];
const REQUIRED_TS_FILES = ['ClientRequest.ts', 'ClientNotification.ts', 'ServerRequest.ts', 'ServerNotification.ts'];
const CACHE_MANIFEST = '_cweb-schema-manifest.json';

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function resolveRef(schema, ref) {
  if (!ref?.startsWith('#/definitions/')) return null;
  return schema.definitions?.[ref.slice('#/definitions/'.length)] || null;
}

function descriptorFromVariant(schema, variant) {
  const method = variant?.properties?.method?.enum?.[0];
  if (typeof method !== 'string') return null;
  const paramsNode = variant?.properties?.params || null;
  const paramsRef = paramsNode?.$ref || null;
  const paramsSchema = paramsRef ? resolveRef(schema, paramsRef) : paramsNode;
  return {
    method,
    title: variant.title || method,
    description: variant.description || paramsSchema?.description || '',
    paramsRef,
    paramsSchema: paramsSchema || { type: 'object' },
    rootSchema: schema,
  };
}

export function extractMethods(schema) {
  const variants = Array.isArray(schema?.oneOf) ? schema.oneOf : [];
  return variants.map((variant) => descriptorFromVariant(schema, variant)).filter(Boolean);
}

function assertUniqueMethods(items, label) {
  const seen = new Set();
  for (const item of items) {
    if (seen.has(item.method)) throw new Error(`Official ${label} schema contains duplicate method: ${item.method}`);
    seen.add(item.method);
  }
}

export function extractMethodsFromTypeScript(text) {
  const methods = [];
  const seen = new Set();
  for (const match of String(text).matchAll(/"method"\s*:\s*"([^"]+)"/g)) {
    if (!seen.has(match[1])) { seen.add(match[1]); methods.push(match[1]); }
  }
  return methods;
}

export function assertJsonWireCoveredByTypeScript(jsonItems, tsMethods, label) {
  const json = new Set(jsonItems.map((item) => item.method));
  const ts = new Set(tsMethods);
  const jsonOnly = [...json].filter((method) => !ts.has(method));
  const tsOnly = [...ts].filter((method) => !json.has(method));
  if (jsonOnly.length) {
    const error = new Error(`Official ${label} TypeScript export is missing JSON wire methods`);
    error.code = 'OFFICIAL_PROTOCOL_EXPORT_DRIFT';
    error.details = { jsonOnly, tsOnly };
    throw error;
  }
  return { jsonOnly, tsOnly };
}

export function schemaDigest(dir) {
  const hash = crypto.createHash('sha256');
  for (const name of fs.readdirSync(dir).filter((x) => (x.endsWith('.json') || x.endsWith('.ts')) && x !== CACHE_MANIFEST).sort()) {
    hash.update(name); hash.update('\0'); hash.update(fs.readFileSync(path.join(dir, name))); hash.update('\0');
  }
  return hash.digest('hex');
}

export function codexVersion(codexBin) {
  const result = spawnSync(codexBin, ['--version'], {
    encoding: 'utf8', timeout: 15_000, env: sanitizedCodexEnv(),
  });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`Unable to run ${codexBin} --version: ${result.stderr || result.stdout}`);
  return (result.stdout || result.stderr || '').trim();
}

function validateRequiredSchemas(dir) {
  for (const required of [...REQUIRED_SCHEMA_FILES, ...REQUIRED_TS_FILES]) {
    if (!fs.existsSync(path.join(dir, required))) throw new Error(`Codex protocol export is missing ${required}`);
  }
}

function writeCacheManifest(dir, { version, experimental }) {
  const manifest = {
    format: 1,
    codexVersion: version,
    experimental: Boolean(experimental),
    schemaDigest: schemaDigest(dir),
  };
  fs.writeFileSync(path.join(dir, CACHE_MANIFEST), `${JSON.stringify(manifest, null, 2)}\n`, { mode: 0o600 });
  return manifest;
}

function validateCachedSchemas(dir, { version, experimental }) {
  validateRequiredSchemas(dir);
  const file = path.join(dir, CACHE_MANIFEST);
  if (!fs.existsSync(file)) throw new Error('Cached official schema has no version manifest; refresh is required');
  const manifest = readJson(file);
  if (manifest.format !== 1) throw new Error('Cached official schema manifest format is unsupported');
  if (manifest.codexVersion !== version) throw new Error(`Cached schema belongs to ${manifest.codexVersion}, current Codex is ${version}`);
  if (Boolean(manifest.experimental) !== Boolean(experimental)) throw new Error('Cached schema stable/experimental mode does not match this launch');
  const digest = schemaDigest(dir);
  if (manifest.schemaDigest !== digest) throw new Error('Cached official schema digest does not match its manifest');
  return manifest;
}

export function generateOfficialSchemas({ codexBin, targetDir, experimental = false, version = codexVersion(codexBin) }) {
  const parent = path.dirname(targetDir);
  fs.mkdirSync(parent, { recursive: true, mode: 0o700 });
  const temp = `${targetDir}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  fs.mkdirSync(temp, { recursive: true, mode: 0o700 });
  try {
    const jsonArgs = ['app-server', 'generate-json-schema', '--out', temp];
    const tsArgs = ['app-server', 'generate-ts', '--out', temp];
    if (experimental) { jsonArgs.push('--experimental'); tsArgs.push('--experimental'); }
    for (const [label, args] of [['JSON Schema', jsonArgs], ['TypeScript', tsArgs]]) {
      const result = spawnSync(codexBin, args, { encoding: 'utf8', timeout: 60_000, env: sanitizedCodexEnv() });
      if (result.error) throw result.error;
      if (result.status !== 0) throw new Error(`Official ${label} generation failed: ${result.stderr || result.stdout}`);
    }
    validateRequiredSchemas(temp);
    writeCacheManifest(temp, { version, experimental });

    const backup = `${targetDir}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.bak`;
    const hadTarget = fs.existsSync(targetDir);
    try {
      if (hadTarget) fs.renameSync(targetDir, backup);
      fs.renameSync(temp, targetDir);
      if (hadTarget) fs.rmSync(backup, { recursive: true, force: true });
    } catch (error) {
      if (!fs.existsSync(targetDir) && hadTarget && fs.existsSync(backup)) fs.renameSync(backup, targetDir);
      throw error;
    } finally {
      fs.rmSync(backup, { recursive: true, force: true });
    }
  } catch (error) {
    fs.rmSync(temp, { recursive: true, force: true });
    throw error;
  }
}

function bundleForDescriptor(descriptor) {
  if (!descriptor) return null;
  return {
    $schema: descriptor.rootSchema?.$schema || 'http://json-schema.org/draft-07/schema#',
    definitions: descriptor.rootSchema?.definitions || {},
    ...descriptor.paramsSchema,
  };
}

export class OfficialSchemaRegistry {
  constructor({ dir, codexBin, experimental = false, refresh = true }) {
    this.dir = dir;
    this.codexBin = codexBin;
    this.experimental = experimental;
    this.version = codexVersion(codexBin);
    if (refresh || !fs.existsSync(path.join(dir, 'ClientRequest.json'))) {
      generateOfficialSchemas({ codexBin, targetDir: dir, experimental, version: this.version });
    } else {
      validateCachedSchemas(dir, { version: this.version, experimental });
    }

    this.clientRequestSchema = readJson(path.join(dir, 'ClientRequest.json'));
    this.clientNotificationSchema = readJson(path.join(dir, 'ClientNotification.json'));
    this.serverRequestSchema = readJson(path.join(dir, 'ServerRequest.json'));
    this.serverNotificationSchema = readJson(path.join(dir, 'ServerNotification.json'));
    this.requests = extractMethods(this.clientRequestSchema);
    this.notifications = extractMethods(this.clientNotificationSchema);
    this.serverRequests = extractMethods(this.serverRequestSchema);
    this.serverNotifications = extractMethods(this.serverNotificationSchema);
    const tsExports = {
      ClientRequest: extractMethodsFromTypeScript(fs.readFileSync(path.join(dir, 'ClientRequest.ts'), 'utf8')),
      ClientNotification: extractMethodsFromTypeScript(fs.readFileSync(path.join(dir, 'ClientNotification.ts'), 'utf8')),
      ServerRequest: extractMethodsFromTypeScript(fs.readFileSync(path.join(dir, 'ServerRequest.ts'), 'utf8')),
      ServerNotification: extractMethodsFromTypeScript(fs.readFileSync(path.join(dir, 'ServerNotification.ts'), 'utf8')),
    };
    this.exportCoverage = {
      clientRequests: assertJsonWireCoveredByTypeScript(this.requests, tsExports.ClientRequest, 'ClientRequest'),
      clientNotifications: assertJsonWireCoveredByTypeScript(this.notifications, tsExports.ClientNotification, 'ClientNotification'),
      serverRequests: assertJsonWireCoveredByTypeScript(this.serverRequests, tsExports.ServerRequest, 'ServerRequest'),
      serverNotifications: assertJsonWireCoveredByTypeScript(this.serverNotifications, tsExports.ServerNotification, 'ServerNotification'),
    };
    assertUniqueMethods(this.requests, 'ClientRequest');
    assertUniqueMethods(this.notifications, 'ClientNotification');
    assertUniqueMethods(this.serverRequests, 'ServerRequest');
    assertUniqueMethods(this.serverNotifications, 'ServerNotification');
    if (!this.requests.length) throw new Error('Official ClientRequest method set is unexpectedly empty');

    this.requestMap = new Map(this.requests.map((x) => [x.method, x]));
    this.notificationMap = new Map(this.notifications.map((x) => [x.method, x]));
    this.serverRequestMap = new Map(this.serverRequests.map((x) => [x.method, x]));
    this.serverNotificationMap = new Map(this.serverNotifications.map((x) => [x.method, x]));
    this.digest = schemaDigest(dir);
  }

  getRequest(method) { return this.requestMap.get(method) || null; }
  getNotification(method) { return this.notificationMap.get(method) || null; }
  getServerRequest(method) { return this.serverRequestMap.get(method) || null; }
  getServerNotification(method) { return this.serverNotificationMap.get(method) || null; }
  getSchemaBundle(kind, method) {
    const maps = {
      requests: this.requestMap,
      notifications: this.notificationMap,
      serverRequests: this.serverRequestMap,
      serverNotifications: this.serverNotificationMap,
    };
    return bundleForDescriptor(maps[kind]?.get(method) || null);
  }

  summary() {
    return {
      codexVersion: this.version,
      schemaDigest: this.digest,
      experimental: this.experimental,
      clientRequests: this.requests.length,
      clientNotifications: this.notifications.length,
      serverRequests: this.serverRequests.length,
      serverNotifications: this.serverNotifications.length,
      typeScriptOnlyExports: Object.fromEntries(Object.entries(this.exportCoverage).map(([key, value]) => [key, value.tsOnly])),
    };
  }
}

const NEUTRAL_ROOT_SCHEMA = Object.freeze({
  $schema: 'http://json-schema.org/draft-07/schema#',
  definitions: {
    UserInput: {
      oneOf: [
        { type: 'object', properties: { type: { enum: ['text'] }, text: { type: 'string' } }, required: ['type', 'text'] },
        { type: 'object', properties: { type: { enum: ['image'] }, url: { type: 'string' } }, required: ['type', 'url'] },
        { type: 'object', properties: { type: { enum: ['localImage'] }, path: { type: 'string' } }, required: ['type', 'path'] },
      ],
    },
    SandboxPolicy: {
      oneOf: [
        { type: 'object', properties: { type: { enum: ['dangerFullAccess'] } } },
        { type: 'object', properties: { type: { enum: ['readOnly'] } } },
        { type: 'object', properties: { type: { enum: ['externalSandbox'] } } },
      ],
    },
  },
});

function neutralDescriptor(method, title, properties = {}) {
  return {
    method,
    title,
    description: `${title} (neutral platform runtime)`,
    paramsRef: null,
    paramsSchema: { type: 'object', properties },
    rootSchema: NEUTRAL_ROOT_SCHEMA,
  };
}

const NEUTRAL_CLIENT_REQUESTS = Object.freeze([
  neutralDescriptor('model/list', 'List models', { cursor: { type: 'string' }, limit: { type: 'integer' } }),
  neutralDescriptor('thread/start', 'Start thread', {
    cwd: { type: 'string' },
    model: { type: 'string' },
    effort: { type: 'string' },
    name: { type: 'string' },
    historyMode: { type: 'string' },
    approvalPolicy: { type: 'string' },
    sandbox: { type: 'string' },
    permissions: { type: 'object' },
    config: { type: 'object' },
  }),
  neutralDescriptor('thread/list', 'List threads', {
    limit: { type: 'integer' },
    cursor: { type: 'string' },
    archived: { type: 'boolean' },
    cwd: { anyOf: [{ type: 'string' }, { type: 'array', items: { type: 'string' } }] },
    searchTerm: { type: 'string' },
    sortKey: { type: 'string' },
    sortDirection: { type: 'string' },
    includedThreadIds: { type: 'array', items: { type: 'string' } },
    useStateDbOnly: { type: 'boolean' },
  }),
  neutralDescriptor('thread/loaded/list', 'List loaded threads', {}),
  neutralDescriptor('thread/read', 'Read thread', { threadId: { type: 'string' }, includeTurns: { type: 'boolean' } }),
  neutralDescriptor('thread/resume', 'Resume thread', {
    threadId: { type: 'string' },
    model: { type: 'string' },
    effort: { type: 'string' },
    excludeTurns: { type: 'boolean' },
    approvalPolicy: { type: 'string' },
    sandbox: { type: 'string' },
    permissions: { type: 'object' },
    config: { type: 'object' },
  }),
  neutralDescriptor('thread/unsubscribe', 'Unsubscribe thread', { threadId: { type: 'string' } }),
  neutralDescriptor('thread/name/set', 'Rename thread', { threadId: { type: 'string' }, name: { type: 'string' } }),
  neutralDescriptor('thread/archive', 'Archive thread', { threadId: { type: 'string' } }),
  neutralDescriptor('thread/unarchive', 'Unarchive thread', { threadId: { type: 'string' } }),
  neutralDescriptor('thread/delete', 'Delete thread', { threadId: { type: 'string' } }),
  neutralDescriptor('thread/fork', 'Fork thread', {
    threadId: { type: 'string' },
    cwd: { type: 'string' },
    name: { type: 'string' },
    lastTurnId: { type: 'string' },
    approvalPolicy: { type: 'string' },
    sandbox: { type: 'string' },
    permissions: { type: 'object' },
  }),
  neutralDescriptor('thread/turns/list', 'List thread turns', {
    threadId: { type: 'string' },
    limit: { type: 'integer' },
    cursor: { type: 'string' },
    sortDirection: { type: 'string' },
    itemsView: { type: 'string' },
  }),
  neutralDescriptor('thread/items/list', 'List turn items', {
    threadId: { type: 'string' },
    turnId: { type: 'string' },
    limit: { type: 'integer' },
    cursor: { type: 'string' },
    sortDirection: { type: 'string' },
  }),
  neutralDescriptor('thread/searchOccurrences', 'Search thread occurrences', {
    threadId: { type: 'string' },
    searchTerm: { type: 'string' },
    limit: { type: 'integer' },
    cursor: { type: 'string' },
  }),
  neutralDescriptor('thread/settings/update', 'Update thread settings', {
    threadId: { type: 'string' },
    model: { type: 'string' },
    effort: { type: 'string' },
    collaborationMode: { type: ['object', 'null'] },
    cwd: { type: 'string' },
    approvalPolicy: { type: 'string' },
    sandboxPolicy: { type: 'object' },
    permissions: { type: ['object', 'null'] },
  }),
  neutralDescriptor('thread/compact/start', 'Compact thread context', { threadId: { type: 'string' } }),
  neutralDescriptor('turn/start', 'Start turn', {
    threadId: { type: 'string' },
    model: { type: 'string' },
    effort: { type: 'string' },
    input: { type: 'array' },
    cwd: { type: 'string' },
    approvalPolicy: { type: 'string' },
    sandboxPolicy: { type: 'object' },
    permissions: { type: ['object', 'null'] },
    clientUserMessageId: { type: 'string' },
    turnTrigger: { type: 'string' },
    collaborationMode: { type: ['object', 'null'] },
    outputSchema: { type: 'object' },
    developerInstructions: { type: 'string' },
  }),
  neutralDescriptor('turn/interrupt', 'Interrupt turn', { threadId: { type: 'string' }, turnId: { type: 'string' } }),
  neutralDescriptor('turn/steer', 'Steer turn', {
    threadId: { type: 'string' },
    expectedTurnId: { type: 'string' },
    input: { type: 'array' },
    clientUserMessageId: { type: 'string' },
  }),
  neutralDescriptor('account/read', 'Read account status', { refreshToken: { type: 'boolean' } }),
  neutralDescriptor('account/rateLimits/read', 'Read rate limits', {}),
  neutralDescriptor('account/usage/read', 'Read account usage', {}),
  neutralDescriptor('mcpServerStatus/list', 'List MCP server status', { detail: { type: 'string' }, threadId: { type: 'string' } }),
  neutralDescriptor('skills/list', 'List skills', {}),
  neutralDescriptor('app/installed', 'List installed apps', {}),
  neutralDescriptor('fs/createDirectory', 'Create attachment directory', { path: { type: 'string' }, recursive: { type: 'boolean' } }),
  neutralDescriptor('fs/writeFile', 'Write attachment file', { path: { type: 'string' }, dataBase64: { type: 'string' } }),
]);

const NEUTRAL_SERVER_REQUESTS = Object.freeze([
  neutralDescriptor('item/commandExecution/requestApproval', 'Command approval', {}),
  neutralDescriptor('item/fileChange/requestApproval', 'File change approval', {}),
  neutralDescriptor('item/tool/requestUserInput', 'Tool user input', {}),
  neutralDescriptor('mcpServer/elicitation/request', 'MCP elicitation', {}),
]);

const NEUTRAL_SERVER_NOTIFICATIONS = Object.freeze([
  neutralDescriptor('turn/started', 'Turn started', {}),
  neutralDescriptor('turn/completed', 'Turn completed', {}),
  neutralDescriptor('turn/plan/updated', 'Turn plan updated', {}),
  neutralDescriptor('item/started', 'Item started', {}),
  neutralDescriptor('item/completed', 'Item completed', {}),
  neutralDescriptor('item/agentMessage/delta', 'Agent message delta', {}),
  neutralDescriptor('item/reasoning/summaryTextDelta', 'Reasoning delta', {}),
  neutralDescriptor('item/commandExecution/outputDelta', 'Command output delta', {}),
  neutralDescriptor('item/plan/delta', 'Plan delta', {}),
  neutralDescriptor('thread/settings/updated', 'Thread settings updated', {}),
  neutralDescriptor('thread/tokenUsage/updated', 'Thread token usage updated', {}),
  neutralDescriptor('thread/compacted', 'Thread compacted', {}),
]);

export class NeutralSchemaRegistry {
  constructor({ experimental = true, reason = null } = {}) {
    this.isNeutral = true;
    this.experimental = Boolean(experimental);
    this.version = 'neutral-platform';
    this.reason = reason ? String(reason) : null;
    this.requests = [...NEUTRAL_CLIENT_REQUESTS];
    this.notifications = [];
    this.serverRequests = [...NEUTRAL_SERVER_REQUESTS];
    this.serverNotifications = [...NEUTRAL_SERVER_NOTIFICATIONS];
    this.requestMap = new Map(this.requests.map((x) => [x.method, x]));
    this.notificationMap = new Map();
    this.serverRequestMap = new Map(this.serverRequests.map((x) => [x.method, x]));
    this.serverNotificationMap = new Map(this.serverNotifications.map((x) => [x.method, x]));
    this.digest = crypto.createHash('sha256')
      .update(JSON.stringify(this.requests.map((x) => x.method)))
      .digest('hex');
  }

  getRequest(method) { return this.requestMap.get(method) || null; }
  getNotification(method) { return this.notificationMap.get(method) || null; }
  getServerRequest(method) { return this.serverRequestMap.get(method) || null; }
  getServerNotification(method) { return this.serverNotificationMap.get(method) || null; }
  getSchemaBundle(kind, method) {
    const maps = {
      requests: this.requestMap,
      notifications: this.notificationMap,
      serverRequests: this.serverRequestMap,
      serverNotifications: this.serverNotificationMap,
    };
    return bundleForDescriptor(maps[kind]?.get(method) || null);
  }

  summary() {
    return {
      codexVersion: this.version,
      neutralFallback: true,
      ...(this.reason ? { fallbackReason: this.reason } : {}),
      schemaDigest: this.digest,
      experimental: this.experimental,
      clientRequests: this.requests.length,
      clientNotifications: this.notifications.length,
      serverRequests: this.serverRequests.length,
      serverNotifications: this.serverNotifications.length,
      typeScriptOnlyExports: {},
    };
  }
}
