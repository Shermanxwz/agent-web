import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import os from 'node:os';
import { inspectOwnedLocalTree, removeOwnedLocalTree, treeIdentity } from './local-tree-removal.mjs';
import { assertNoDeploymentReferences } from './collection-deployment.mjs';
import { createUsageCounter, entryIdentity, inspectWorkspace } from './collection-storage.mjs';
import path from 'node:path';
import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash, randomUUID } from 'node:crypto';
import { listCodexMcpServers, readCodexMcpServers } from './mcp-servers.mjs';
import { normalizeAccountAppIds } from './collection-apps.mjs';

export const collectionContext = new AsyncLocalStorage();

const SCHEMA_VERSION = 2;
const COLLECTION_NAME_LIMIT = 160;
const MEMORY_LIMIT = 64_000;
const MCP_NAME_LIMIT = 100;
const MCP_CACHE_TTL_MS = 5_000;

export function scopeError(code, message, status = 409) {
  return Object.assign(new Error(message), { code, status });
}

export function runtimeState() {
  return {
    fatalCodexError: null,
    restartTimer: null,
    restartAttempt: 0,
    bootId: randomUUID(),
    startedAt: Date.now(),
    plans: new Map(),
    dedupe: new Map(),
    turns: new Set(),
    turnStartedAt: new Map(),
    threadNames: new Map(),
    threadCwds: new Map(),
    tokenUsageByThread: new Map(),
  };
}

// Unified local architecture: every ordinary and collection session runs in the
// single host runtime and host stateDir. Keep scopedConfig as a clean identity
// wrapper for compatibility with existing call sites.
export function scopedConfig(base) {
  return base;
}

export function normalizeCollectionName(value) {
  if (typeof value !== 'string') throw scopeError('COLLECTION_NAME_INVALID', '请输入项目集合名称。', 400);
  const cleaned = value.trim().replace(/\s+/g, ' ');
  if (!cleaned || cleaned.length > COLLECTION_NAME_LIMIT || /[\0-\x1f\x7f]/u.test(cleaned)) {
    throw scopeError('COLLECTION_NAME_INVALID', `集合名称须为 1–${COLLECTION_NAME_LIMIT} 个有效字符。`, 400);
  }
  return cleaned;
}

export function normalizeMcpServerNames(value) {
  if (!Array.isArray(value)) throw scopeError('INVALID_MCP_SERVERS', 'MCP 服务器列表格式无效。', 400);
  const unique = new Set();
  for (const raw of value) {
    if (typeof raw !== 'string') throw scopeError('INVALID_MCP_SERVERS', 'MCP 服务器名称必须是字符串。', 400);
    const name = raw.trim();
    if (!name || name.length > MCP_NAME_LIMIT || /[\0-\x1f\x7f]/u.test(name)) {
      throw scopeError('INVALID_MCP_SERVERS', 'MCP 服务器名称无效。', 400);
    }
    unique.add(name);
  }
  return [...unique];
}

function tomlKey(name) {
  return /^[A-Za-z0-9_-]+$/.test(name) ? name : JSON.stringify(name);
}

export function isPathInside(rootDir, candidatePath) {
  if (typeof rootDir !== 'string' || typeof candidatePath !== 'string' || !rootDir || !candidatePath) return false;
  const root = path.resolve(rootDir);
  const candidate = path.resolve(candidatePath);
  const rel = path.relative(root, candidate);
  return rel === '' || (!rel.startsWith(`..${path.sep}`) && rel !== '..' && !path.isAbsolute(rel));
}

function sourceCodexHome(explicit = '') {
  if (typeof explicit === 'string' && explicit.trim()) return path.resolve(explicit);
  return path.resolve(process.env.CODEX_HOME || path.join(os.homedir(), '.codex'));
}

// Compute per-thread Codex config overrides so a collection thread running on
// the unified default Codex App Server only exposes the collection's allowed
// MCP servers and account connectors.
// IMPORTANT: Codex rejects `mcp_servers.<name>.enabled=false` for any <name>
// not defined in config.toml (`invalid transport`), so we strictly filter
// against `availableMcpNames` returned by `readCodexMcpServers()`.
export function buildCodexThreadConfig(collection, { availableMcpNames = [], accountAppsInventory = null } = {}) {
  if (!collection || typeof collection !== 'object') return {};
  const overrides = {};
  if (Array.isArray(collection.mcpServers) && Array.isArray(availableMcpNames) && availableMcpNames.length > 0) {
    const allowed = new Set(collection.mcpServers);
    for (const name of availableMcpNames) {
      if (typeof name !== 'string' || !name) continue;
      overrides[`mcp_servers.${tomlKey(name)}.enabled`] = allowed.has(name);
    }
  }
  if (Array.isArray(collection.accountApps)) {
    overrides['apps._default.enabled'] = false;
    const chosen = new Set(collection.accountApps);
    if (accountAppsInventory && Array.isArray(accountAppsInventory.apps)) {
      const eligible = new Set(
        accountAppsInventory.apps.filter((app) => app.enabled && app.callable).map((app) => app.id),
      );
      const allIds = new Set([
        ...accountAppsInventory.apps.map((app) => app.id),
        ...(Array.isArray(accountAppsInventory.configuredIds) ? accountAppsInventory.configuredIds : []),
        ...collection.accountApps,
      ]);
      for (const id of allIds) {
        if (typeof id !== 'string' || id === '_default' || !/^[A-Za-z0-9_-]+$/.test(id)) continue;
        overrides[`apps.${id}.enabled`] = eligible.has(id) && chosen.has(id);
      }
    } else {
      for (const id of chosen) {
        if (typeof id !== 'string' || id === '_default' || !/^[A-Za-z0-9_-]+$/.test(id)) continue;
        overrides[`apps.${id}.enabled`] = true;
      }
    }
  }
  return overrides;
}

async function workspaceIdentity(dir) {
  if (!createUsageCounter().safe(dir)) throw scopeError('COLLECTION_PATH_UNSAFE', '无法确认集合目录位于本机。');
  const info = await inspectOwnedLocalTree(dir);
  if (info && !info.stat.isDirectory()) throw scopeError('COLLECTION_PATH_UNSAFE', '集合目录已被替换。');
  return treeIdentity(info?.stat);
}

function sanitizeStoredMemory(raw) {
  if (!raw || typeof raw !== 'object') {
    return { instructions: '', revision: '0', updatedAt: null };
  }
  const instructions = typeof raw.instructions === 'string' ? raw.instructions.slice(0, MEMORY_LIMIT) : '';
  const revision = raw.revision != null && String(raw.revision).trim() ? String(raw.revision).trim() : (instructions ? '1' : '0');
  const updatedAt = typeof raw.updatedAt === 'string' && raw.updatedAt ? raw.updatedAt : null;
  return { instructions, revision, updatedAt };
}

function sanitizeStoredCollection(raw, fallbackRoot) {
  if (!raw || typeof raw !== 'object') return null;
  if (raw.status === 'deleted' || raw.status === 'deleting') return null;
  const id = typeof raw.id === 'string' ? raw.id.trim() : '';
  if (!id || !/^[A-Za-z0-9_-]{3,128}$/.test(id)) return null;
  let name;
  try { name = normalizeCollectionName(raw.name); }
  catch { return null; }
  const colPath = typeof raw.path === 'string' && path.isAbsolute(raw.path)
    ? path.resolve(raw.path)
    : path.join(path.resolve(fallbackRoot), id);
  const nowIso = new Date().toISOString();
  const createdAt = typeof raw.createdAt === 'string' && raw.createdAt ? raw.createdAt : nowIso;
  const updatedAt = typeof raw.updatedAt === 'string' && raw.updatedAt ? raw.updatedAt : createdAt;
  const mcpServers = Array.isArray(raw.mcpServers)
    ? [...new Set(raw.mcpServers.filter((item) => typeof item === 'string' && item.trim()).map((item) => item.trim()))]
    : [];
  const accountApps = Array.isArray(raw.accountApps)
    ? [...new Set(raw.accountApps.filter((item) => typeof item === 'string' && /^[A-Za-z0-9_-]+$/.test(item) && item !== '_default'))]
    : undefined;
  const threadIds = Array.isArray(raw.threadIds)
    ? [...new Set(raw.threadIds.filter((item) => typeof item === 'string' && item.trim()).map((item) => item.trim()))]
    : [];
  const mcpRevision = Number.isInteger(raw.mcpRevision) && raw.mcpRevision > 0 ? raw.mcpRevision : 1;
  let memory = sanitizeStoredMemory(raw.memory);
  // Migrate legacy v1 on-disk memory/collection.json if inline memory is absent.
  if (!memory.instructions && !raw.memory) {
    try {
      const legacyMemPath = path.join(colPath, 'memory', 'collection.json');
      if (fsSync.existsSync(legacyMemPath)) {
        const parsed = JSON.parse(fsSync.readFileSync(legacyMemPath, 'utf8'));
        memory = sanitizeStoredMemory(parsed);
      }
    } catch { /* ignore unreadable legacy memory */ }
  }
  return {
    id,
    name,
    path: colPath,
    workspaceIdentity: typeof raw.workspaceIdentity === 'string' ? raw.workspaceIdentity : '',
    createdAt,
    updatedAt,
    mcpServers,
    ...(accountApps !== undefined ? { accountApps } : {}),
    mcpRevision,
    threadIds,
    detachedThreadIds: Array.isArray(raw.detachedThreadIds)
      ? [...new Set(raw.detachedThreadIds.filter((tid) => typeof tid === 'string' && tid && !threadIds.includes(tid)))]
      : [],
    memory,
  };
}

export class LocalCollections {
  constructor({
    stateDir,
    defaultRoot,
    codexBin = 'codex',
    codexHome = '',
    readApps = null,
    activityProbe = null,
    checkDeployment = assertNoDeploymentReferences,
    onRegisterWorkspace = null,
  }) {
    this.stateDir = path.resolve(stateDir);
    this.registryFile = path.join(this.stateDir, 'collections.json');
    this.legacyRegistryFile = path.join(this.stateDir, 'local-collections', 'collections.json');
    this.defaultRoot = path.resolve(defaultRoot);
    this.codexBin = codexBin;
    this.codexHome = codexHome;
    this.readApps = readApps;
    this.activityProbe = activityProbe;
    this.checkDeployment = checkDeployment;
    this.onRegisterWorkspace = onRegisterWorkspace;
    this.data = { version: SCHEMA_VERSION, root: this.defaultRoot, collections: [] };
    this.threadIndex = new Map();
    this.operations = new Set();
    this.writeQueue = Promise.resolve();
    this.mcpCache = { names: null, fetchedAt: 0 };
    this.closing = false;
  }

  #mcpCliOptions() {
    return { codexBin: this.codexBin, codexHome: sourceCodexHome(this.codexHome) };
  }

  #rebuildIndex() {
    this.threadIndex.clear();
    for (const col of this.data.collections) {
      for (const tid of col.threadIds) {
        if (tid) this.threadIndex.set(tid, col.id);
      }
    }
  }

  #serializeCollection(col, activity = null) {
    const base = {
      id: col.id,
      name: col.name,
      path: col.path,
      status: 'active',
      location: 'local',
      createdAt: col.createdAt,
      updatedAt: col.updatedAt,
      mcpServers: [...col.mcpServers],
      ...(col.accountApps !== undefined ? { accountApps: [...col.accountApps] } : {}),
      mcpRevision: col.mcpRevision,
      threadIds: [...col.threadIds],
      threadCount: col.threadIds.length,
      memory: {
        hasInstructions: Boolean(col.memory?.instructions?.trim()),
        revision: col.memory?.revision || '0',
        updatedAt: col.memory?.updatedAt || null,
      },
      // Compatibility shape for schedule bindings that inspect collection.projects.
      projects: [{ id: col.id, name: col.name, path: col.path }],
    };
    if (activity) base.activity = activity;
    return base;
  }

  async #persist() {
    if (this.registryError) throw this.registryError;
    const snapshot = `${JSON.stringify({
      version: SCHEMA_VERSION,
      root: this.data.root,
      collections: this.data.collections,
    }, null, 2)}\n`;
    const run = async () => {
      await fs.mkdir(this.stateDir, { recursive: true, mode: 0o700 });
      const tmp = `${this.registryFile}.tmp-${process.pid}-${randomUUID().slice(0, 8)}`;
      await fs.writeFile(tmp, snapshot, { mode: 0o600 });
      await fs.rename(tmp, this.registryFile);
      try { await fs.chmod(this.registryFile, 0o600); } catch { /* best effort */ }
    };
    const next = this.writeQueue.then(run, run);
    this.writeQueue = next.catch(() => {});
    return next;
  }

  async init() {
    await fs.mkdir(this.stateDir, { recursive: true, mode: 0o700 });
    this.registryError = null;
    let sourcePath = null;
    let migratedFromLegacy = false, pinnedDirectory = false;
    if (fsSync.existsSync(this.registryFile)) {
      sourcePath = this.registryFile;
    } else if (fsSync.existsSync(this.legacyRegistryFile)) {
      sourcePath = this.legacyRegistryFile;
      migratedFromLegacy = true;
    }
    let loadedRoot = this.defaultRoot;
    const loadedCollections = [];
    if (sourcePath) {
      try {
        const parsed = JSON.parse(await fs.readFile(sourcePath, 'utf8'));
        if (typeof parsed?.root === 'string' && path.isAbsolute(parsed.root)) {
          loadedRoot = path.resolve(parsed.root);
        }
        if (!Array.isArray(parsed?.collections)) throw new Error('Missing collection list');
        const rawList = parsed.collections;
        const seenIds = new Set();
        for (const item of rawList) {
          const clean = sanitizeStoredCollection(item, loadedRoot);
          if (!clean || seenIds.has(clean.id)) continue;
          if (!clean.workspaceIdentity && path.basename(clean.path) === clean.id) {
            // Pin legacy directories once, never re-adopt a replacement on restart.
            try {
              clean.workspaceIdentity = await workspaceIdentity(clean.path);
              pinnedDirectory = true;
            } catch { /* Keep the registry readable. Deletion will fail closed. */ }
          }
          seenIds.add(clean.id);
          loadedCollections.push(clean);
        }
      } catch (error) {
        // A corrupt or unreadable registry must not be overwritten by an empty one.
        console.error(`[local-collections] Failed to load registry ${sourcePath}: ${error?.message || error}`);
        this.registryError = scopeError('COLLECTIONS_UNAVAILABLE', '本地集合记录读取失败，已保留原记录。', 503);
        return;
      }
    }
    this.data = { version: SCHEMA_VERSION, root: loadedRoot, collections: loadedCollections };
    this.#rebuildIndex();
    await fs.mkdir(this.data.root, { recursive: true, mode: 0o700 }).catch(() => {});
    for (const col of this.data.collections) {
      if (typeof this.onRegisterWorkspace === 'function') {
        try { this.onRegisterWorkspace(col.path); } catch { /* best effort */ }
      }
    }
    if (migratedFromLegacy || pinnedDirectory || !fsSync.existsSync(this.registryFile)) {
      await this.#persist();
    }
  }

  async exclusive(id, fn) {
    if (this.closing) throw scopeError('GATEWAY_SHUTTING_DOWN', '服务正在关闭，请稍后重试。', 503);
    const key = String(id || '');
    if (this.operations.has(key)) {
      throw scopeError('COLLECTION_BUSY', '该项目集合正在执行其他管理操作，请稍候重试。', 409);
    }
    this.operations.add(key);
    try { return await fn(); }
    finally { this.operations.delete(key); }
  }

  getSync(id) {
    const key = String(id || '').trim();
    if (!key) return null;
    return this.data.collections.find((col) => col.id === key) || null;
  }

  async get(id) {
    const col = this.getSync(id);
    if (!col) throw scopeError('COLLECTION_NOT_FOUND', '找不到该项目集合。', 404);
    return this.#serializeCollection(col);
  }

  listSync() {
    if (this.registryError) throw this.registryError;
    return this.data.collections.map((col) => this.#serializeCollection(col));
  }

  async list() {
    if (this.registryError) throw this.registryError;
    const items = [];
    for (const col of this.data.collections) {
      let activity = { kind: 'idle', activeCount: 0, waitingCount: 0, startedAt: null, threads: [] };
      if (typeof this.activityProbe === 'function') {
        try {
          const probed = await this.activityProbe(col);
          if (probed && typeof probed === 'object') activity = probed;
        } catch { /* fallback idle */ }
      }
      items.push(this.#serializeCollection(col, activity));
    }
    return {
      root: this.data.root,
      location: 'local',
      capabilities: { supported: true, mode: 'unified-local' },
      collections: items,
    };
  }

  findForThread(threadId, cwd = '') {
    const tid = typeof threadId === 'string' ? threadId.trim() : '';
    if (tid) {
      const mappedId = this.threadIndex.get(tid);
      if (mappedId) {
        const col = this.getSync(mappedId);
        if (col) return col;
      }
    }
    if (typeof cwd === 'string' && cwd.trim() && path.isAbsolute(cwd.trim())) {
      const resolvedCwd = path.resolve(cwd.trim());
      let best = null;
      for (const col of this.data.collections) {
        // Moving a chat changes its membership, not the native rollout's cwd.
        // A path hint must never silently reattach an explicitly removed chat.
        if (tid && col.detachedThreadIds.includes(tid)) continue;
        if (isPathInside(col.path, resolvedCwd)) {
          if (!best || col.path.length > best.path.length) best = col;
        }
      }
      if (best) return best;
    }
    return null;
  }

  async attachThread(collectionId, threadId) {
    const tid = typeof threadId === 'string' ? threadId.trim() : '';
    if (!tid) throw scopeError('MISSING_THREAD_ID', '缺少会话编号。', 400);
    const target = this.getSync(collectionId);
    if (!target) throw scopeError('COLLECTION_NOT_FOUND', '找不到目标项目集合。', 404);
    const owner = this.threadIndex.get(tid);
    if (owner && owner !== target.id) throw scopeError('COLLECTION_THREAD_OWNED', '该会话已属于其他集合，请先移出。', 409);
    if (this.operations.has(target.id)) throw scopeError('COLLECTION_BUSY', '该项目集合正在执行管理操作，请稍后再试。', 409);
    if (!target.threadIds.includes(tid)) {
      target.detachedThreadIds = target.detachedThreadIds.filter((id) => id !== tid);
      target.threadIds.push(tid);
      target.updatedAt = new Date().toISOString();
      this.#rebuildIndex();
      await this.#persist();
    }
    return this.#serializeCollection(target);
  }

  async detachThread(threadId, { collectionId = '', deleted = false } = {}) {
    const tid = typeof threadId === 'string' ? threadId.trim() : '';
    if (!tid) return false;
    const owner = this.threadIndex.get(tid);
    if (owner && collectionId && owner !== collectionId) return false;
    let changed = false;
    for (const col of this.data.collections) {
      if (collectionId && col.id !== collectionId) continue;
      const bound = col.threadIds.includes(tid);
      const excluded = col.detachedThreadIds.includes(tid);
      if (deleted ? !bound && !excluded : excluded || (!bound && !collectionId)) continue;
      if (this.operations.has(col.id) && !deleted) throw scopeError('COLLECTION_BUSY', '该项目集合正在执行管理操作，请稍后再试。', 409);
      col.threadIds = col.threadIds.filter((id) => id !== tid);
      if (deleted) col.detachedThreadIds = col.detachedThreadIds.filter((id) => id !== tid);
      else col.detachedThreadIds.push(tid);
      col.updatedAt = new Date().toISOString();
      changed = true;
    }
    if (changed) {
      this.#rebuildIndex();
      await this.#persist();
    }
    return changed;
  }

  async availableMcpServerNames({ refresh = false } = {}) {
    const now = Date.now();
    if (!refresh && Array.isArray(this.mcpCache.names) && (now - this.mcpCache.fetchedAt) < MCP_CACHE_TTL_MS) {
      return this.mcpCache.names;
    }
    const servers = await readCodexMcpServers(this.#mcpCliOptions());
    const names = servers.map((srv) => srv.name);
    this.mcpCache = { names, fetchedAt: now };
    return names;
  }

  async mcpServers() {
    try {
      const servers = await listCodexMcpServers({ ...this.#mcpCliOptions(), describeConnection: true });
      // Display entries have a length limit. Do not overwrite the full policy cache.
      return servers;
    } catch {
      throw scopeError('MCP_SERVERS_UNAVAILABLE', '无法读取 Codex 的 MCP 配置，请稍后重试。', 503);
    }
  }

  async accountApps({ refresh = false, requireInventory = false } = {}) {
    if (typeof this.readApps !== 'function') return { apps: [], configuredIds: [] };
    try {
      return await this.readApps({ refresh });
    } catch {
      if (requireInventory) throw scopeError('ACCOUNT_APPS_UNAVAILABLE', '无法读取账号应用，请稍后重试。', 503);
      return { apps: [], configuredIds: [] };
    }
  }

  async validateMcpChoice(value, previous = []) {
    const chosen = normalizeMcpServerNames(value);
    if (!chosen.length) return [];
    const available = new Set(await this.availableMcpServerNames({ refresh: true }));
    const missing = chosen.filter((name) => !available.has(name) && !previous.includes(name));
    if (missing.length) {
      throw scopeError('MCP_SERVER_NOT_FOUND', `找不到以下 MCP 服务器：${missing.join(', ')}`, 400);
    }
    return chosen;
  }

  async validateAppChoice(value, previous = []) {
    const chosen = normalizeAccountAppIds(value);
    if (!chosen.length) return [];
    const inventory = await this.accountApps({ refresh: true });
    if (Array.isArray(inventory?.apps) && (inventory.apps.length > 0 || this.readApps)) {
      const eligible = new Set(inventory.apps.filter((app) => app.enabled && app.callable).map((app) => app.id));
      const unavailable = chosen.filter((id) => !eligible.has(id) && !previous.includes(id));
      if (unavailable.length) {
        throw scopeError('ACCOUNT_APP_UNAVAILABLE', `以下账号连接器当前不可用：${unavailable.join(', ')}`, 400);
      }
    }
    return chosen;
  }

  async buildThreadConfig(collection) {
    if (!collection) return {};
    let availableMcpNames = [];
    if (Array.isArray(collection.mcpServers)) {
      try { availableMcpNames = await this.availableMcpServerNames(); }
      catch { availableMcpNames = []; }
    }
    let accountAppsInventory = null;
    if (Array.isArray(collection.accountApps)) {
      try { accountAppsInventory = await this.accountApps({ refresh: false }); }
      catch { accountAppsInventory = null; }
    }
    return buildCodexThreadConfig(collection, { availableMcpNames, accountAppsInventory });
  }

  async create({ name, mcpServers = [], accountApps } = {}) {
    if (this.registryError) throw this.registryError;
    const cleanName = normalizeCollectionName(name);
    const duplicate = this.data.collections.find((col) => col.name.toLowerCase() === cleanName.toLowerCase());
    if (duplicate) {
      throw scopeError('COLLECTION_NAME_EXISTS', `已存在名为「${cleanName}」的项目集合。`, 409);
    }
    const cleanMcp = mcpServers === undefined ? [] : await this.validateMcpChoice(mcpServers);
    const cleanApps = accountApps === undefined ? undefined : await this.validateAppChoice(accountApps);
    const id = `c-${randomUUID()}`;
    const colPath = path.join(this.data.root, id);
    if (!createUsageCounter().safe(colPath)) throw scopeError('COLLECTION_PATH_UNSAFE', '请选择本机目录。');
    await fs.mkdir(this.data.root, { recursive: true, mode: 0o700 });
    await fs.mkdir(colPath, { mode: 0o700 });
    const nowIso = new Date().toISOString();
    const record = {
      id,
      name: cleanName,
      path: colPath,
      workspaceIdentity: await workspaceIdentity(colPath),
      createdAt: nowIso,
      updatedAt: nowIso,
      mcpServers: cleanMcp,
      ...(cleanApps !== undefined ? { accountApps: cleanApps } : {}),
      mcpRevision: 1,
      threadIds: [],
      detachedThreadIds: [],
      memory: { instructions: '', revision: '0', updatedAt: null },
    };
    this.data.collections.push(record);
    this.#rebuildIndex();
    await this.#persist();
    if (typeof this.onRegisterWorkspace === 'function') {
      try { this.onRegisterWorkspace(colPath); } catch { /* best effort */ }
    }
    return this.#serializeCollection(record);
  }

  async rename(id, nextName) {
    return this.exclusive(id, async () => {
      const col = this.getSync(id);
      if (!col) throw scopeError('COLLECTION_NOT_FOUND', '找不到该项目集合。', 404);
      const cleanName = normalizeCollectionName(nextName);
      const duplicate = this.data.collections.find((item) => item.id !== col.id && item.name.toLowerCase() === cleanName.toLowerCase());
      if (duplicate) {
        throw scopeError('COLLECTION_NAME_EXISTS', `已存在名为「${cleanName}」的项目集合。`, 409);
      }
      col.name = cleanName;
      col.updatedAt = new Date().toISOString();
      await this.#persist();
      return this.#serializeCollection(col);
    });
  }

  async getMemory(id) {
    const col = this.getSync(id);
    if (!col) throw scopeError('COLLECTION_NOT_FOUND', '找不到该项目集合。', 404);
    return {
      instructions: col.memory?.instructions || '',
      revision: col.memory?.revision || '0',
      updatedAt: col.memory?.updatedAt || null,
      legacyMemories: [],
    };
  }

  async setMemory(id, { instructions, revision } = {}) {
    return this.exclusive(id, async () => {
      const col = this.getSync(id);
      if (!col) throw scopeError('COLLECTION_NOT_FOUND', '找不到该项目集合。', 404);
      if (typeof instructions !== 'string') {
        throw scopeError('INVALID_MEMORY', '集合指令内容必须是文本。', 400);
      }
      if (instructions.length > MEMORY_LIMIT) {
        throw scopeError('MEMORY_TOO_LARGE', `集合指令与记忆不能超过 ${MEMORY_LIMIT} 个字符。`, 400);
      }
      const currentRev = String(col.memory?.revision || '0');
      if (revision !== undefined && revision !== null && String(revision) !== '' && String(revision) !== currentRev) {
        throw scopeError('MEMORY_REVISION_CONFLICT', '集合记忆已在其他标签页更新，请刷新后重新编辑。', 409);
      }
      const nextRev = String((Number.parseInt(currentRev, 10) || 0) + 1);
      const updatedAt = new Date().toISOString();
      col.memory = { instructions, revision: nextRev, updatedAt };
      col.updatedAt = updatedAt;
      await this.#persist();
      return { instructions, revision: nextRev, updatedAt, legacyMemories: [] };
    });
  }

  async setMcpServers(id, mcpServers, accountApps) {
    return this.exclusive(id, async () => {
      const col = this.getSync(id);
      if (!col) throw scopeError('COLLECTION_NOT_FOUND', '找不到该项目集合。', 404);
      const nextMcp = mcpServers === undefined ? col.mcpServers : await this.validateMcpChoice(mcpServers, col.mcpServers);
      let nextApps = col.accountApps;
      if (accountApps === null) {
        nextApps = undefined;
      } else if (accountApps !== undefined) {
        nextApps = await this.validateAppChoice(accountApps, col.accountApps);
      }
      col.mcpServers = nextMcp;
      if (nextApps === undefined) delete col.accountApps;
      else col.accountApps = nextApps;
      col.mcpRevision = (Number(col.mcpRevision) || 1) + 1;
      col.updatedAt = new Date().toISOString();
      await this.#persist();
      return {
        collection: this.#serializeCollection(col),
        mcpServers: [...col.mcpServers],
        ...(col.accountApps !== undefined ? { accountApps: [...col.accountApps] } : {}),
        mcpRevision: col.mcpRevision,
      };
    });
  }

  async storagePlan(col, { discoverOwnedThreadIds, inspectStorage } = {}) {
    const resolved = path.resolve(col.path);
    if (path.basename(resolved) !== col.id || resolved === this.data.root || resolved === os.homedir()
        || isPathInside(resolved, this.stateDir) || isPathInside(this.stateDir, resolved)
        || isPathInside(resolved, sourceCodexHome(this.codexHome)) || isPathInside(sourceCodexHome(this.codexHome), resolved)
        || this.data.collections.some(other => other.id !== col.id && (isPathInside(resolved, other.path) || isPathInside(other.path, resolved)))) {
      throw scopeError('COLLECTION_PATH_UNSAFE', '无法确认集合专属目录，操作已停止。', 409);
    }
    const identity = await workspaceIdentity(resolved);
    if (!col.workspaceIdentity || (identity !== 'absent' && identity !== col.workspaceIdentity)) {
      throw scopeError('COLLECTION_PATH_CHANGED', '集合目录已被替换或无法确认归属，已停止操作。');
    }
    const discovery = await discoverOwnedThreadIds?.(col) || [];
    const discovered = Array.isArray(discovery) ? discovery : discovery.owned;
    const excluded = new Set(col.detachedThreadIds);
    const ids = [...new Set([...col.threadIds, ...discovered].filter(tid => tid && !excluded.has(tid)
      && (!this.threadIndex.has(tid) || this.threadIndex.get(tid) === col.id)))];
    const plan = inspectStorage ? await inspectStorage(col, ids) : createUsageCounter();
    if (!inspectStorage) {
      Object.assign(plan, await inspectWorkspace(plan, resolved));
      plan.add('metadataBytes', Buffer.byteLength(JSON.stringify(col)));
    }
    plan.threadIds = ids;
    plan.identity = identity;
    // A matching cwd is a useful sidebar hint but not proof of ownership.
    plan.uncertain = (discovery.candidates || []).filter(tid => !plan.allIds?.has(tid));
    plan.totals.threadCount = ids.length;
    plan.totals.revision = createHash('sha256').update(JSON.stringify([
      col.id, col.updatedAt, identity, plan.workspaceRevision, [...(plan.allIds || ids)].sort(),
    ])).digest('hex');
    return plan;
  }

  async checkPurge(col, plan) {
    if (plan.uncertain.length) throw scopeError('COLLECTION_UNCERTAIN', '有会话仅工作目录相同，无法确认归属。请先移出，若需一并删除可再移入。');
    if (plan.totals.truncated) throw scopeError('COLLECTION_INCOMPLETE', '集合清单未核对完毕，已停止删除。');
    await this.checkDeployment(col.path);
    if (await workspaceIdentity(col.path) !== plan.identity) throw scopeError('COLLECTION_PATH_CHANGED', '集合目录已变化，已停止操作。');
  }

  async usage(id, options) {
    const col = this.getSync(id);
    if (!col) throw scopeError('COLLECTION_NOT_FOUND', '找不到该项目集合。', 404);
    const plan = await this.storagePlan(col, options);
    const { totals } = plan;
    if (options?.confirmDeletion) await this.checkPurge(col, plan);
    return { id: col.id, name: col.name, path: col.path, ...totals };
  }

  async setRoot(nextRoot) {
    if (typeof nextRoot !== 'string' || !path.isAbsolute(nextRoot) || /[\0\r\n]/u.test(nextRoot) || nextRoot.length > 4096) {
      throw scopeError('COLLECTION_ROOT_INVALID', '请输入有效的绝对目录路径。', 400);
    }
    const resolved = path.resolve(nextRoot);
    const fsRoot = path.parse(resolved).root;
    const home = path.resolve(os.homedir());
    if (resolved === fsRoot || resolved === home || isPathInside(this.stateDir, resolved) || isPathInside(resolved, this.stateDir)) {
      throw scopeError('COLLECTION_ROOT_UNSAFE', '该目录不能用作项目集合根目录。', 400);
    }
    if (['/proc', '/sys', '/dev', '/run'].some((sysDir) => isPathInside(sysDir, resolved))) {
      throw scopeError('COLLECTION_ROOT_UNSAFE', '系统虚拟目录不能用作项目集合根目录。', 403);
    }
    for (const col of this.data.collections) {
      if (isPathInside(col.path, resolved)) {
        throw scopeError('COLLECTION_ROOT_OVERLAP', '新的集合根目录不能位于现有集合目录内部。', 409);
      }
    }
    await fs.mkdir(resolved, { recursive: true, mode: 0o700 });
    this.data.root = resolved;
    await this.#persist();
    return { root: this.data.root, location: 'local' };
  }

  async assertPathOutsideCollections(candidate, { allowAncestor = false } = {}) {
    if (typeof candidate !== 'string' || !candidate.trim() || !path.isAbsolute(candidate.trim())) return;
    const resolved = path.resolve(candidate.trim());
    if (resolved === this.data.root || isPathInside(this.data.root, resolved)) {
      throw scopeError('CONVERSATION_COLLECTION_OVERLAP', '普通会话目录不能与项目集合目录重叠。', 409);
    }
    for (const col of this.data.collections) {
      if (isPathInside(col.path, resolved) || (!allowAncestor && isPathInside(resolved, col.path))) {
        throw scopeError('CONVERSATION_COLLECTION_OVERLAP', `目录与项目集合「${col.name}」冲突。`, 409);
      }
    }
  }

  async delete(id, confirmName, options = {}) {
    return this.exclusive(id, async () => {
      const col = this.getSync(id);
      if (!col) throw scopeError('COLLECTION_NOT_FOUND', '找不到该项目集合。', 404);
      const expected = col.name;
      const provided = typeof confirmName === 'string' ? confirmName.trim() : '';
      if (!provided || provided !== expected) {
        throw scopeError('COLLECTION_DELETE_CONFIRM_MISMATCH', `请输入完整的集合名称「${expected}」以确认永久删除。`, 400);
      }
      const { isThreadActive, deleteThread, onDeleted, beforeDelete, revision } = options;
      const plan = await this.storagePlan(col, options);
      if (plan.totals.truncated) throw scopeError('COLLECTION_INCOMPLETE', '集合清单未核对完毕，尚未删除。', 409);
      if (revision && revision !== plan.totals.revision) throw scopeError('COLLECTION_CHANGED', '集合成员或文件已变化，请重新打开删除确认。', 409);
      if (isThreadActive) {
        for (const tid of plan.allIds || plan.threadIds) {
          if (await isThreadActive(tid)) throw scopeError('COLLECTION_BUSY', '集合内有运行中或排队的会话，请结束后再删除。', 409);
        }
      }
      const toDelete = [...(plan.native?.children || [])].reverse().concat(plan.threadIds);
      if (toDelete.length && !deleteThread) throw scopeError('COLLECTION_DELETE_UNAVAILABLE', '会话清理服务不可用。', 503);
      await options.prepare?.(col, plan); // Read-only peer scan.
      await this.checkPurge(col, plan);
      if (plan.inventory) {
        const scan = createUsageCounter();
        const current = await inspectWorkspace(scan, col.path);
        if (scan.totals.truncated || current.workspaceRevision !== plan.workspaceRevision) {
          throw scopeError('COLLECTION_CHANGED', '集合文件已变化，请重新核对后删除。');
        }
      }
      await beforeDelete?.(col, plan);
      const deletedThreadIds = [];
      for (const tid of toDelete) {
        await deleteThread(tid, col, plan);
        deletedThreadIds.push(tid);
      }
      // Keep the registry (including membership) until every stage succeeds.
      // Partial cleanup can be retried even if a native rollout has disappeared.
      await options.verifyThreads?.(col, plan);
      await this.checkPurge(col, plan);
      await removeOwnedLocalTree(col.path, {
        identity: plan.identity,
        checkEntry(file, stat) {
          if (plan.inventory && plan.inventory.get(file) !== entryIdentity(stat)) {
            throw scopeError('COLLECTION_CHANGED', '清理期间有文件发生变化，已停止。请重新核对后重试。');
          }
        },
      });
      await onDeleted?.(col, deletedThreadIds, plan);
      const previous = this.data.collections;
      this.data.collections = previous.filter((item) => item.id !== col.id);
      this.#rebuildIndex();
      try { await this.#persist(); }
      catch (error) { this.data.collections = previous; this.#rebuildIndex(); throw error; }
      return {
        deleted: true,
        id: col.id,
        name: col.name,
        deletedThreadIds,
      };
    });
  }

  async close() {
    this.closing = true;
    await this.writeQueue.catch(() => {});
  }
}
