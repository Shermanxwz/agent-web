import fs from 'node:fs/promises';
import { constants as fsConstants } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

const REGISTRY_VERSION = 1;
const REGISTRY_FILE = 'collections.json';
const COLLECTION_ID = /^c-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const PROJECT_ID = /^p-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const STATUSES = new Set(['active', 'archived', 'deleting', 'delete_failed']);
const NAME_LIMIT = 200;
export const MEMORY_MAX_CHARS = 8_000;
const MEMORY_GATEWAY_DIRECTORY = '.gateway';
const MEMORY_DIRECTORY = 'memory';
const MEMORY_PROJECT_DIRECTORY = 'projects';
const COLLECTION_MEMORY_FILE = 'collection.json';
const PROJECT_MEMORY_FILE = (id) => `${id}.json`;
const MEMORY_FILE_MAX_BYTES = 64 * 1024;
const O_NOFOLLOW = fsConstants.O_NOFOLLOW || 0;
const O_DIRECTORY = fsConstants.O_DIRECTORY || 0;
const MEMORY_DIRECTORY_FLAGS = fsConstants.O_RDONLY | O_NOFOLLOW | O_DIRECTORY;
const MEMORY_FILE_FLAGS = fsConstants.O_RDONLY | O_NOFOLLOW;
const CREATE_INTENT_PREFIX = '.collection-create-';
const CREATE_INTENT_SUFFIX = '.json';
const CREATE_INTENT_VERSION = 1;
const CREATE_INTENT_MAX_BYTES = 64 * 1024;
const DURABLE_DIRECTORY_UNSUPPORTED = new Set(['EINVAL', 'ENOTSUP', 'EOPNOTSUPP']);
// Usage is an observational scan and is bounded so a malformed or enormous
// tree cannot monopolize the service. Deletion deliberately uses an unlimited
// preflight and is therefore not blocked by this reporting limit.
const MAX_USAGE_ENTRIES = 1_000_000;
const MAX_USAGE_DEPTH = 128;
let bootIdPromise;

const PUBLIC_DIRECTORY_NAMES = Object.freeze({
  home: ['home'],
  codexHome: ['home', '.codex'],
  cache: ['cache'],
  tmp: ['tmp'],
  projects: ['projects'],
});

function httpStatusForCode(code) {
  if (code === 'COLLECTION_NOT_FOUND' || code === 'PROJECT_NOT_FOUND' || code?.endsWith('_NOT_FOUND')) return 404;
  if (code === 'DELETE_CONFIRMATION_REQUIRED' || code?.startsWith('INVALID_')) return 400;
  if (code === 'REGISTRY_INVALID' || code === 'REGISTRY_WRITE_FAILED') return 500;
  if (code === 'REGISTRY_COMMIT_UNCERTAIN') return 503;
  if (code === 'ROOT_UNAVAILABLE' || code === 'STATE_UNAVAILABLE' || code === 'STATE_REPLACED' || code === 'PATH_REPLACED') return 503;
  if (code === 'MEMORY_PATH_UNSAFE' || code === 'MEMORY_READ_FAILED' || code === 'MEMORY_WRITE_FAILED') return 503;
  return 409;
}

export class CollectionStoreError extends Error {
  constructor(code, message, details = undefined) {
    super(message);
    this.name = 'CollectionStoreError';
    this.code = code;
    this.status = httpStatusForCode(code);
    if (details !== undefined) this.details = details;
  }
}

function failure(code, message, details = undefined) {
  return new CollectionStoreError(code, message, details);
}

function isMissing(error) {
  return error?.code === 'ENOENT' || error?.code === 'ENOTDIR';
}

function asAbsolute(value, label) {
  if (typeof value !== 'string' || value.length === 0 || value.includes('\0')) {
    throw failure('INVALID_PATH', `${label} 必须是绝对路径。`);
  }
  if (!path.isAbsolute(value)) throw failure('INVALID_PATH', `${label} 必须是绝对路径。`);
  return path.resolve(value);
}

function isPathInside(parent, child, allowEqual = false) {
  const relative = path.relative(parent, child);
  if (relative === '') return allowEqual;
  return relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

function sameDeviceInode(left, right) {
  return Boolean(left && right && String(left.dev) === String(right.dev) && String(left.ino) === String(right.ino));
}

function sameMountIdentity(left, right) {
  if (right.mountId == null) return true;
  // Registries written before boot-aware mount guards deliberately fall back
  // to their persistent dev/ino ownership check.
  if (right.bootId == null) return true;
  if (left.mountId == null || left.bootId == null) return false;
  if (right.mountSignature && left.mountSignature !== right.mountSignature) return false;
  if (String(left.bootId) !== String(right.bootId)) return true;
  return String(left.mountId) === String(right.mountId);
}

function sameIdentity(left, right) {
  if (!sameDeviceInode(left, right)) return false;
  if (!sameMountIdentity(left, right)) return false;
  return true;
}

function identityFromStat(stat, realpath = undefined) {
  const result = { dev: String(stat.dev), ino: String(stat.ino) };
  if (realpath !== undefined) result.realpath = realpath;
  return result;
}

function decodeMountPath(value) {
  return value.replace(/\\([0-7]{3})/g, (_match, octal) => String.fromCharCode(Number.parseInt(octal, 8)));
}

async function currentBootId() {
  if (!bootIdPromise) {
    bootIdPromise = fs.readFile('/proc/sys/kernel/random/boot_id', 'utf8')
      .then((value) => value.trim())
      .catch(() => '');
  }
  return bootIdPromise;
}

async function readMountTable() {
  let text;
  try { text = await fs.readFile('/proc/self/mountinfo', 'utf8'); }
  catch { return []; }
  const mounts = [];
  for (const line of text.split('\n')) {
    const fields = line.split(' - ', 2);
    const pre = fields[0]?.split(' ') || [];
    if (pre.length < 6) continue;
    const mountPoint = path.resolve(decodeMountPath(pre[4]));
    const mountId = String(pre[0]);
    if (!/^\d+$/.test(mountId)) continue;
    const post = fields[1]?.split(' ') || [];
    const mountSignature = [pre[2], decodeMountPath(pre[3]), post[0] || '', decodeMountPath(post[1] || '')].join('|');
    mounts.push({ mountId, mountPoint, mountSignature });
  }
  return mounts;
}

async function mountForPath(target, mounts = undefined) {
  const table = mounts || await readMountTable();
  let selected = null;
  for (const mount of table) {
    if (!isPathInside(mount.mountPoint, target, true)) continue;
    if (!selected || isPathInside(selected.mountPoint, mount.mountPoint, false)) selected = mount;
  }
  return selected;
}

async function mountIdentityForPath(target, mounts = undefined) {
  const mount = await mountForPath(target, mounts);
  if (!mount) return null;
  return { ...mount, bootId: await currentBootId() };
}

function clone(value) {
  return value == null ? value : JSON.parse(JSON.stringify(value));
}

function normalizeName(value, label = '名称') {
  if (typeof value !== 'string') throw failure('INVALID_NAME', `${label} 必须是字符串。`);
  const name = value.trim();
  if (!name) throw failure('INVALID_NAME', `${label} 不能为空。`);
  if (name.length > NAME_LIMIT) throw failure('INVALID_NAME', `${label} 不能超过 ${NAME_LIMIT} 个字符。`);
  if ([...name].some((character) => {
    const code = character.codePointAt(0);
    return code <= 0x1f || code === 0x7f;
  })) throw failure('INVALID_NAME', `${label} 不能包含控制字符。`);
  return name;
}

const MCP_SERVER_NAME_LIMIT = 100;
const MCP_SERVER_LIMIT = 256;

// Names are the only MCP data a collection record stores. The choice is
// normalized here so a corrupt registry or API body can never widen it.
export function normalizeMcpServerNames(value, code = 'INVALID_MCP_SERVERS') {
  if (!Array.isArray(value) || value.length > MCP_SERVER_LIMIT) throw failure(code, 'MCP 服务器选择无效。');
  const names = new Set();
  for (const item of value) {
    if (typeof item !== 'string' || !item || item.length > MCP_SERVER_NAME_LIMIT || /[\u0000-\u001f\u007f]/.test(item)) {
      throw failure(code, 'MCP 服务器名称无效。');
    }
    names.add(item);
  }
  return [...names];
}

function idForCollection() {
  return `c-${randomUUID()}`;
}

function idForProject() {
  return `p-${randomUUID()}`;
}

function parseIdentity(value, label) {
  if (!value || (typeof value !== 'object')) throw failure('REGISTRY_INVALID', `${label} 身份记录无效。`);
  if (value.dev == null || value.ino == null) throw failure('REGISTRY_INVALID', `${label} 身份记录不完整。`);
  return {
    dev: String(value.dev),
    ino: String(value.ino),
    ...(typeof value.realpath === 'string' ? { realpath: path.resolve(value.realpath) } : {}),
    ...(value.mountId != null ? { mountId: String(value.mountId) } : {}),
    ...(typeof value.mountPoint === 'string' ? { mountPoint: path.resolve(value.mountPoint) } : {}),
    ...(typeof value.mountSignature === 'string' ? { mountSignature: value.mountSignature } : {}),
    ...(typeof value.bootId === 'string' ? { bootId: value.bootId } : {}),
  };
}

function createIntentPath(stateDir, id) {
  return path.join(stateDir, `${CREATE_INTENT_PREFIX}${id}${CREATE_INTENT_SUFFIX}`);
}

function decodeCreateIntent(value) {
  if (!value || typeof value !== 'object' || value.version !== CREATE_INTENT_VERSION) return null;
  const id = String(value.id || '');
  if (!COLLECTION_ID.test(id)) return null;
  const name = normalizeName(value.name, '集合名称');
  const rootPath = asAbsolute(value.rootPath, 'creation root');
  const collectionPath = asAbsolute(value.collectionPath, 'creation collection');
  if (path.dirname(collectionPath) !== rootPath || path.basename(collectionPath) !== id) return null;
  const rootIdentity = parseIdentity(value.rootIdentity, 'creation root');
  const collectionIdentity = value.collectionIdentity == null ? null : parseIdentity(value.collectionIdentity, 'creation collection');
  return { version: CREATE_INTENT_VERSION, id, name, rootPath, collectionPath, rootIdentity, collectionIdentity };
}

async function syncDirectoryDurably(directory) {
  let handle;
  try {
    handle = await fs.open(directory, MEMORY_DIRECTORY_FLAGS);
    await handle.sync();
  } catch (error) {
    // A few filesystems do not support fsync on directory descriptors. The
    // file fsync and atomic rename still provide the strongest portable
    // guarantee available there; surface every other failure.
    if (!DURABLE_DIRECTORY_UNSUPPORTED.has(error?.code)) throw error;
  } finally {
    await handle?.close().catch(() => {});
  }
}

function errorRecord(error, bytesFreed = undefined) {
  const record = {
    code: typeof error?.code === 'string' ? error.code : 'DELETE_FAILED',
    message: String(error?.message || error || '删除失败').slice(0, 1000),
    status: Number.isInteger(error?.status) ? error.status : httpStatusForCode(typeof error?.code === 'string' ? error.code : 'DELETE_FAILED'),
    at: new Date().toISOString(),
  };
  if (Number.isFinite(bytesFreed)) record.bytesFreed = bytesFreed;
  return record;
}

function emptyMemory() {
  return { instructions: '', revision: '0', updatedAt: null, maxChars: MEMORY_MAX_CHARS };
}

function publicMemory(value) {
  return {
    instructions: value.instructions,
    revision: value.revision,
    updatedAt: value.updatedAt,
    maxChars: MEMORY_MAX_CHARS,
  };
}

function nextMemoryRevision(revision) {
  if (/^\d+$/.test(revision)) return (BigInt(revision) + 1n).toString();
  return randomUUID();
}

function safePublicPaths(collectionPath) {
  const paths = {};
  for (const [key, parts] of Object.entries(PUBLIC_DIRECTORY_NAMES)) paths[key] = path.join(collectionPath, ...parts);
  return paths;
}

function publicProject(project) {
  return { id: project.id, name: project.name, path: project.path };
}

function publicCollection(collection) {
  const paths = safePublicPaths(collection.path);
  return {
    id: collection.id,
    name: collection.name,
    path: collection.path,
    status: collection.status,
    createdAt: collection.createdAt,
    home: paths.home,
    codexHome: paths.codexHome,
    cache: paths.cache,
    tmp: paths.tmp,
    projectsPath: paths.projects,
    paths: { root: collection.path, ...paths },
    projects: collection.projects.map(publicProject),
    ...(Array.isArray(collection.mcpServers) ? { mcpServers: [...collection.mcpServers] } : {}),
    ...(collection.error ? { error: clone(collection.error) } : {}),
  };
}

export class CollectionStore {
  constructor({ stateDir, defaultRoot, maxUsageEntries = MAX_USAGE_ENTRIES } = {}) {
    this.stateDir = asAbsolute(stateDir, 'stateDir');
    this.defaultRoot = asAbsolute(defaultRoot, 'defaultRoot');
    this.registryPath = path.join(this.stateDir, REGISTRY_FILE);
    this.maxUsageEntries = Number.isFinite(maxUsageEntries) && maxUsageEntries > 0
      ? Math.floor(maxUsageEntries) : MAX_USAGE_ENTRIES;
    this._root = null;
    this._rootIdentity = null;
    this._rootError = null;
    this._stateIdentity = null;
    this._collections = [];
    this._initialized = false;
    this._initPromise = null;
    this._queue = Promise.resolve();
  }

  async init() {
    if (this._initialized) return this;
    if (this._initPromise) return this._initPromise;
    this._initPromise = this._initialize();
    try {
      await this._initPromise;
      return this;
    } catch (error) {
      this._initPromise = null;
      throw error;
    }
  }

  async _initialize() {
    await this._ensureStateDirectory(true);
    const registry = await this._readRegistry();
    if (!registry) {
      // The registry is created before the first collection can be created.
      // A later missing registry therefore cannot be assumed to describe a
      // fresh installation: replacing it with an empty one could orphan
      // registered collections. Refuse to initialize when collection-owned
      // recovery evidence is present, while allowing the gateway's other
      // state files to coexist in this directory.
      await this._assertFreshState();
      const rootIdentity = await this._validateRoot(this.defaultRoot, { allowCreate: true, label: 'defaultRoot' });
      this._root = this.defaultRoot;
      this._rootIdentity = rootIdentity;
      this._collections = [];
      await this._writeRegistry();
      this._initialized = true;
      return;
    }

    // Recovery may delete only an intent that is absent from a trusted
    // registry. Keep this boundary explicit: malformed, partially decoded or
    // replaced registries must fail closed before any orphan cleanup runs.
    let registryTrusted = false;
    if (registry.version !== REGISTRY_VERSION || !Array.isArray(registry.collections)) {
      throw failure('REGISTRY_INVALID', '项目集合注册表版本或结构无效。');
    }
    const root = this._validateRootSyntax(registry.root, 'registry root');
    const rootIdentity = parseIdentity(registry.rootIdentity, 'registry root');
    const stateIdentity = await this._readDirectoryIdentity(this.stateDir, 'stateDir', { access: true });
    this._stateIdentity = stateIdentity;
    this._root = root;
    this._rootIdentity = rootIdentity;
    this._collections = registry.collections.map((item, index) => this._decodeCollection(item, index));
    this._assertNoNestedCollectionRoots(this._root, { allowCurrentRoot: true });
    registryTrusted = true;
    // A removable/custom mount may be unavailable during service startup. Keep
    // the registry loaded so list() can report the condition and an explicit
    // create/get/delete operation can return a precise storage error. Never
    // create the missing path or silently fall back to defaultRoot here.
    try {
      await this._assertDirectoryIdentity(this._root, this._rootIdentity, '项目根目录', { access: true });
    } catch (error) {
      this._rootError = errorRecord(error);
    }
    if (registryTrusted) await this._recoverCreateIntents();
    this._initialized = true;
  }

  async _assertFreshState() {
    let stateEntries;
    try { stateEntries = await fs.readdir(this.stateDir); }
    catch (error) { throw failure('REGISTRY_INVALID', '注册表缺失且状态目录无法确认。', { cause: error.code }); }
    if (stateEntries.some((name) => name.startsWith(CREATE_INTENT_PREFIX))) {
      throw failure('REGISTRY_INVALID', '注册表缺失且存在未完成的项目集合状态。');
    }

    let rootStat;
    try { rootStat = await fs.lstat(this.defaultRoot); }
    catch (error) {
      if (isMissing(error)) return;
      throw failure('REGISTRY_INVALID', '注册表缺失且默认根目录无法确认。', { cause: error.code });
    }
    if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
      throw failure('REGISTRY_INVALID', '注册表缺失且默认根目录不是受保护的普通目录。');
    }
    let rootEntries;
    try { rootEntries = await fs.readdir(this.defaultRoot); }
    catch (error) { throw failure('REGISTRY_INVALID', '注册表缺失且默认根目录无法确认。', { cause: error.code }); }
    if (rootEntries.some((name) => COLLECTION_ID.test(name))) {
      throw failure('REGISTRY_INVALID', '注册表缺失且默认根目录包含项目集合目录。');
    }
  }

  _enqueue(task) {
    const run = this._queue.then(task, task);
    this._queue = run.catch(() => {});
    return run;
  }

  async _ready() {
    await this.init();
  }

  async _ensureStateDirectory(allowCreate = false) {
    let stat;
    try {
      stat = await fs.lstat(this.stateDir);
    } catch (error) {
      if (!isMissing(error) || !allowCreate) throw failure('STATE_UNAVAILABLE', '状态目录不可用。', { cause: error.code });
      await fs.mkdir(this.stateDir, { recursive: true, mode: 0o700 });
      stat = await fs.lstat(this.stateDir);
    }
    if (stat.isSymbolicLink() || !stat.isDirectory()) throw failure('STATE_UNAVAILABLE', '状态目录必须是普通目录。');
    try { await fs.access(this.stateDir, fsConstants.R_OK | fsConstants.W_OK); }
    catch (error) { throw failure('STATE_UNAVAILABLE', '状态目录不可读写。', { cause: error.code }); }
    let realpath;
    try { realpath = await fs.realpath(this.stateDir); }
    catch (error) { throw failure('STATE_UNAVAILABLE', '状态目录无法解析。', { cause: error.code }); }
    this._stateIdentity = identityFromStat(stat, realpath);
    return this._stateIdentity;
  }

  async _assertStateIdentity() {
    const actual = await this._readDirectoryIdentity(this.stateDir, 'stateDir', { access: true });
    if (!sameIdentity(actual, this._stateIdentity)) throw failure('STATE_REPLACED', '状态目录身份已改变，已停止写入。');
    return actual;
  }

  async _readDirectoryIdentity(target, label, { access = false } = {}) {
    let stat;
    try {
      stat = await fs.lstat(target);
    } catch (error) {
      if (isMissing(error)) throw failure('ROOT_UNAVAILABLE', `${label} 不存在或挂载已消失。`, { cause: error.code });
      throw failure('ROOT_UNAVAILABLE', `${label} 无法访问。`, { cause: error.code });
    }
    if (stat.isSymbolicLink()) throw failure('PATH_REPLACED', `${label} 不能是符号链接。`);
    if (!stat.isDirectory()) throw failure('ROOT_UNAVAILABLE', `${label} 必须是目录。`);
    const realpath = await fs.realpath(target).catch((error) => {
      throw failure('ROOT_UNAVAILABLE', `${label} 无法解析。`, { cause: error.code });
    });
    if (path.resolve(realpath) !== path.resolve(target)) throw failure('PATH_REPLACED', `${label} 路径包含符号链接。`);
    if (access) {
      try { await fs.access(target, fsConstants.R_OK | fsConstants.W_OK); }
      catch (error) { throw failure('ROOT_UNAVAILABLE', `${label} 不可读写。`, { cause: error.code }); }
    }
    const identity = identityFromStat(stat, realpath);
    const mount = await mountIdentityForPath(target);
    if (mount) {
      identity.mountId = mount.mountId;
      identity.mountPoint = mount.mountPoint;
      identity.mountSignature = mount.mountSignature;
      if (mount.bootId) identity.bootId = mount.bootId;
    }
    return identity;
  }

  async _assertDirectoryIdentity(target, expected, label, options = {}) {
    const actual = await this._readDirectoryIdentity(target, label, options);
    if (!sameIdentity(actual, expected)) throw failure('PATH_REPLACED', `${label} 身份已改变，已停止操作。`);
    return actual;
  }

  async _rejectSymlinkComponents(target) {
    let current = target;
    while (true) {
      try {
        const stat = await fs.lstat(current);
        if (stat.isSymbolicLink()) throw failure('INVALID_ROOT', '路径不能包含符号链接。');
      } catch (error) {
        if (!isMissing(error)) throw error;
      }
      const parent = path.dirname(current);
      if (parent === current) break;
      current = parent;
    }
  }

  _validateRootSyntax(root, label = 'root') {
    const absolute = asAbsolute(root, label);
    if (absolute === path.parse(absolute).root || absolute === os.homedir()) {
      throw failure('INVALID_ROOT', `${label} 不能是系统根目录或用户主目录。`);
    }
    if (absolute === this.stateDir) throw failure('INVALID_ROOT', `${label} 不能与状态目录相同。`);
    return absolute;
  }

  async _validateRoot(root, { allowCreate = false, label = 'root' } = {}) {
    const absolute = this._validateRootSyntax(root, label);
    await this._rejectSymlinkComponents(absolute);
    try {
      return await this._readDirectoryIdentity(absolute, label, { access: true });
    } catch (error) {
      if (!allowCreate || error.code !== 'ROOT_UNAVAILABLE') throw error;
      try {
        await fs.mkdir(absolute, { recursive: true, mode: 0o700 });
      } catch (mkdirError) {
        throw failure('ROOT_UNAVAILABLE', `${label} 无法创建。`, { cause: mkdirError.code });
      }
      return this._readDirectoryIdentity(absolute, label, { access: true });
    }
  }

  _assertNoNestedCollectionRoots(candidate, { allowCurrentRoot = false } = {}) {
    for (const collection of this._collections) {
      const historicalRoot = collection._guard.rootPath;
      if (allowCurrentRoot && candidate === historicalRoot) continue;
      if (isPathInside(candidate, collection.path, true) || isPathInside(collection.path, candidate, true)) {
        throw failure('ROOT_NESTED_COLLECTION', '根目录不能包含或位于已有项目集合目录中。', { collectionId: collection.id });
      }
    }
  }

  async _assertCurrentRoot() {
    const identity = await this._assertDirectoryIdentity(this._root, this._rootIdentity, '项目根目录', { access: true });
    this._rootError = null;
    return identity;
  }

  _decodeCollection(value, index) {
    if (!value || typeof value !== 'object') throw failure('REGISTRY_INVALID', `第 ${index + 1} 个项目集合记录无效。`);
    const id = String(value.id || '');
    if (!COLLECTION_ID.test(id)) throw failure('REGISTRY_INVALID', `项目集合 ID 无效：${id}`);
    const name = normalizeName(value.name, '集合名称');
    const collectionPath = asAbsolute(value.path, 'collection path');
    if (path.basename(collectionPath) !== id) throw failure('REGISTRY_INVALID', '集合路径与 ID 不匹配。');
    const rootPath = this._validateRootSyntax(value._guard?.rootPath || path.dirname(collectionPath), 'collection root path');
    if (path.dirname(collectionPath) !== rootPath || path.join(rootPath, id) !== collectionPath) {
      throw failure('REGISTRY_INVALID', '集合路径不是根目录的直接子目录。');
    }
    const status = String(value.status || '');
    if (!STATUSES.has(status)) throw failure('REGISTRY_INVALID', `集合状态无效：${status}`);
    if (typeof value.createdAt !== 'string' || !value.createdAt) throw failure('REGISTRY_INVALID', '集合创建时间无效。');
    const rootIdentity = parseIdentity(value._guard?.rootIdentity, 'collection root');
    const collectionIdentity = parseIdentity(value._guard?.collectionIdentity, 'collection');
    const mcpServers = value.mcpServers === undefined ? undefined : normalizeMcpServerNames(value.mcpServers, 'REGISTRY_INVALID');
    if (!Array.isArray(value.projects)) throw failure('REGISTRY_INVALID', '集合项目列表无效。');
    const projectIds = new Set();
    const projects = value.projects.map((project, projectIndex) => {
      if (!project || typeof project !== 'object') throw failure('REGISTRY_INVALID', `第 ${index + 1} 个集合的项目记录无效。`);
      const projectId = String(project.id || '');
      if (!PROJECT_ID.test(projectId) || projectIds.has(projectId)) throw failure('REGISTRY_INVALID', '项目 ID 无效或重复。');
      projectIds.add(projectId);
      const projectName = normalizeName(project.name, '项目名称');
      const projectPath = asAbsolute(project.path, 'project path');
      const expectedPath = path.join(collectionPath, 'projects', projectId);
      if (projectPath !== expectedPath) throw failure('REGISTRY_INVALID', `第 ${projectIndex + 1} 个项目路径不属于集合。`);
      const identity = parseIdentity(value._guard?.projects?.[projectId], `project ${projectId}`);
      return { id: projectId, name: projectName, path: projectPath, _identity: identity };
    });
    return {
      id,
      name,
      path: collectionPath,
      status,
      createdAt: value.createdAt,
      projects,
      ...(mcpServers ? { mcpServers } : {}),
      ...(value.error && typeof value.error === 'object' ? { error: clone(value.error) } : {}),
      _guard: {
        rootPath,
        rootIdentity,
        collectionIdentity,
        projects: Object.fromEntries(projects.map((project) => [project.id, project._identity])),
      },
    };
  }

  async _readRegistry() {
    let stat;
    try {
      stat = await fs.lstat(this.registryPath);
    } catch (error) {
      if (isMissing(error)) return null;
      throw failure('REGISTRY_INVALID', '无法读取项目集合注册表。', { cause: error.code });
    }
    if (stat.isSymbolicLink() || !stat.isFile()) throw failure('REGISTRY_INVALID', '项目集合注册表必须是普通文件。');
    let text;
    try { text = await fs.readFile(this.registryPath, 'utf8'); }
    catch (error) { throw failure('REGISTRY_INVALID', '无法读取项目集合注册表。', { cause: error.code }); }
    try { return JSON.parse(text); }
    catch (error) { throw failure('REGISTRY_INVALID', '项目集合注册表不是有效 JSON。', { cause: error.message }); }
  }

  async _writeCreateIntent(intent) {
    await this._assertStateIdentity();
    const target = createIntentPath(this.stateDir, intent.id);
    const temporary = `${target}.${process.pid}.${randomUUID()}.tmp`;
    let handle;
    try {
      handle = await fs.open(temporary, 'wx', 0o600);
      await handle.writeFile(`${JSON.stringify({
        version: CREATE_INTENT_VERSION,
        id: intent.id,
        name: intent.name,
        rootPath: intent.rootPath,
        rootIdentity: clone(intent.rootIdentity),
        collectionPath: intent.collectionPath,
        collectionIdentity: clone(intent.collectionIdentity),
      })}\n`, 'utf8');
      await handle.sync();
      await handle.close();
      handle = undefined;
      await fs.rename(temporary, target);
      try { await fs.chmod(target, 0o600); } catch { /* best effort */ }
      await syncDirectoryDurably(this.stateDir);
    } catch (error) {
      if (handle) await handle.close().catch(() => {});
      await fs.unlink(temporary).catch(() => {});
      throw failure('REGISTRY_WRITE_FAILED', '项目集合创建意图写入失败。', { cause: error.code || error.message });
    }
  }

  async _removeCreateIntent(id) {
    await this._assertStateIdentity();
    const target = createIntentPath(this.stateDir, id);
    let stat;
    try { stat = await fs.lstat(target); }
    catch (error) {
      if (isMissing(error)) return false;
      throw failure('REGISTRY_WRITE_FAILED', '项目集合创建意图无法读取。', { cause: error.code });
    }
    if (stat.isSymbolicLink() || !stat.isFile()) {
      throw failure('STATE_REPLACED', '项目集合创建意图不是受保护的普通文件。');
    }
    await fs.unlink(target);
    await syncDirectoryDurably(this.stateDir);
    return true;
  }

  async _readCreateIntent(file, id) {
    let stat;
    try { stat = await fs.lstat(file); }
    catch (error) {
      if (isMissing(error)) return null;
      return undefined;
    }
    if (stat.isSymbolicLink() || !stat.isFile() || stat.size > CREATE_INTENT_MAX_BYTES || (stat.mode & 0o077)) return undefined;
    let value;
    try { value = JSON.parse(await fs.readFile(file, 'utf8')); }
    catch { return undefined; }
    let intent;
    try { intent = decodeCreateIntent(value); }
    catch { return undefined; }
    if (!intent || intent.id !== id) return undefined;
    return intent;
  }

  async _recoverCreateIntents() {
    let entries;
    try { entries = await fs.readdir(this.stateDir, { withFileTypes: true }); }
    catch { return; }
    const registered = new Set(this._collections.map((collection) => collection.id));
    for (const entry of entries) {
      if (!entry.name.startsWith(CREATE_INTENT_PREFIX) || !entry.name.endsWith(CREATE_INTENT_SUFFIX)) continue;
      const id = entry.name.slice(CREATE_INTENT_PREFIX.length, -CREATE_INTENT_SUFFIX.length);
      if (!COLLECTION_ID.test(id) || !entry.isFile() || entry.isSymbolicLink()) continue;
      const file = path.join(this.stateDir, entry.name);
      const intent = await this._readCreateIntent(file, id);
      if (!intent) continue;

      // A successful registry commit can be followed by a crash before the
      // intent cleanup. It is safe to discard that stale intent without
      // touching the collection itself.
      if (registered.has(intent.id)) {
        await this._removeCreateIntent(intent.id).catch(() => {});
        continue;
      }

      // The intent owns one exact root identity and one direct child path. If
      // a mount was replaced, went offline, or gained a symlink, leave both
      // the intent and data for an operator/retry instead of deleting a path
      // that may now belong to someone else.
      let rootIdentity;
      try { rootIdentity = await this._readDirectoryIdentity(intent.rootPath, '创建根目录', { access: true }); }
      catch { continue; }
      if (!sameIdentity(rootIdentity, intent.rootIdentity)) continue;

      let targetStat;
      try { targetStat = await fs.lstat(intent.collectionPath); }
      catch (error) {
        if (isMissing(error)) await this._removeCreateIntent(intent.id).catch(() => {});
        continue;
      }
      if (targetStat.isSymbolicLink() || !targetStat.isDirectory()) continue;

      let collectionIdentity;
      try { collectionIdentity = await this._readDirectoryIdentity(intent.collectionPath, '未登记集合目录', { access: true }); }
      catch { continue; }
      if (intent.collectionIdentity && !sameIdentity(collectionIdentity, intent.collectionIdentity)) continue;

      // A crash before the post-mkdir identity update leaves no trustworthy
      // directory identity. Only an untouched empty directory is removable
      // in that phase; any content requires the persisted identity update.
      if (!intent.collectionIdentity) {
        let children;
        try { children = await fs.readdir(intent.collectionPath); }
        catch { continue; }
        if (children.length) continue;
      }

      const collection = {
        id: intent.id,
        name: intent.name,
        path: intent.collectionPath,
        _guard: {
          rootPath: intent.rootPath,
          rootIdentity: clone(intent.rootIdentity),
          collectionIdentity: clone(intent.collectionIdentity || collectionIdentity),
          projects: {},
        },
      };
      let removed = false;
      try { removed = await this._removeUnregisteredCollection(collection); }
      catch { /* preserve the intent for a safe retry */ }
      if (removed) await this._removeCreateIntent(intent.id).catch(() => {});
    }
  }

  _registryValue() {
    return {
      version: REGISTRY_VERSION,
      root: this._root,
      rootIdentity: clone(this._rootIdentity),
      collections: this._collections.map((collection) => ({
        id: collection.id,
        name: collection.name,
        path: collection.path,
        status: collection.status,
        createdAt: collection.createdAt,
        projects: collection.projects.map((project) => ({ id: project.id, name: project.name, path: project.path })),
        ...(Array.isArray(collection.mcpServers) ? { mcpServers: [...collection.mcpServers] } : {}),
        ...(collection.error ? { error: clone(collection.error) } : {}),
        _guard: {
          rootPath: collection._guard.rootPath,
          rootIdentity: clone(collection._guard.rootIdentity),
          collectionIdentity: clone(collection._guard.collectionIdentity),
          projects: Object.fromEntries(collection.projects.map((project) => [project.id, clone(project._identity)])),
        },
      })),
    };
  }

  async _writeRegistry() {
    await this._assertStateIdentity();
    const temporary = path.join(this.stateDir, `.${REGISTRY_FILE}.${process.pid}.${randomUUID()}.tmp`);
    let handle;
    let renamed = false;
    try {
      handle = await fs.open(temporary, 'wx', 0o600);
      await handle.writeFile(`${JSON.stringify(this._registryValue(), null, 2)}\n`, 'utf8');
      await handle.sync();
      await handle.close();
      handle = undefined;
      await fs.rename(temporary, this.registryPath);
      renamed = true;
      try { await fs.chmod(this.registryPath, 0o600); } catch { /* best effort */ }
      try {
        await this._syncRegistryDirectory();
      } catch (error) {
        // The atomic rename already made this registry version visible. A
        // directory fsync failure therefore leaves the durable state
        // uncertain; callers must preserve data that the new registry may
        // already reference instead of treating this as an ordinary write
        // failure and rolling it back.
        const uncertain = failure('REGISTRY_COMMIT_UNCERTAIN', '项目集合注册表提交状态无法确认。', {
          cause: error.code || error.message,
        });
        uncertain.committed = true;
        throw uncertain;
      }
    } catch (error) {
      if (handle) await handle.close().catch(() => {});
      await fs.unlink(temporary).catch(() => {});
      if (renamed && error?.committed === true) throw error;
      throw failure('REGISTRY_WRITE_FAILED', '项目集合注册表写入失败。', { cause: error.code || error.message });
    }
  }

  async _syncRegistryDirectory() {
    await syncDirectoryDurably(this.stateDir);
  }

  async _find(id) {
    const value = String(id || '');
    if (!COLLECTION_ID.test(value)) throw failure('COLLECTION_NOT_FOUND', '项目集合不存在。');
    const collection = this._collections.find((item) => item.id === value);
    if (!collection) throw failure('COLLECTION_NOT_FOUND', '项目集合不存在。');
    return collection;
  }

  async _assertCollection(collection, { allowInactive = false, allowMissing = false, checkProjects = true } = {}) {
    if (!allowInactive && collection.status !== 'active') {
      throw failure('COLLECTION_INACTIVE', '项目集合当前未处于活动状态。', { status: collection.status });
    }
    await this._assertDirectoryIdentity(collection._guard.rootPath, collection._guard.rootIdentity, '集合根目录', { access: true });
    if (path.join(collection._guard.rootPath, collection.id) !== collection.path) {
      throw failure('PATH_REPLACED', '集合路径与注册记录不匹配。');
    }
    try {
      await this._assertDirectoryIdentity(collection.path, collection._guard.collectionIdentity, '集合目录', { access: true });
    } catch (error) {
      if (allowMissing && error.code === 'ROOT_UNAVAILABLE') {
        try { await fs.lstat(collection.path); } catch (missingError) {
          if (isMissing(missingError)) return false;
        }
      }
      throw error;
    }
    if (checkProjects) {
      const projectsRoot = path.join(collection.path, 'projects');
      await this._readDirectoryIdentity(projectsRoot, '项目目录', { access: true });
      for (const project of collection.projects) {
        const expectedPath = path.join(projectsRoot, project.id);
        if (project.path !== expectedPath) throw failure('PATH_REPLACED', '项目路径与注册记录不匹配。');
        await this._assertDirectoryIdentity(project.path, project._identity, '项目目录', { access: true });
      }
    }
    return true;
  }

  async _memoryScope(collectionId, projectId, { write = false } = {}) {
    const collection = await this._find(collectionId);
    const hasProject = projectId !== null && projectId !== undefined;
    if (write) {
      if (collection.status !== 'active') {
        throw failure('COLLECTION_INACTIVE', '只有活动中的项目集合可以写入记忆。', { status: collection.status });
      }
      await this._assertCollection(collection, { checkProjects: hasProject });
    } else {
      if (!['active', 'archived'].includes(collection.status)) {
        throw failure('COLLECTION_INACTIVE', '当前项目集合不能读取记忆。', { status: collection.status });
      }
      await this._assertCollection(collection, { allowInactive: true, checkProjects: hasProject });
    }
    if (!hasProject) return { collection, project: null };
    const id = String(projectId);
    if (!PROJECT_ID.test(id)) throw failure('PROJECT_NOT_FOUND', '项目不存在。');
    const project = collection.projects.find((item) => item.id === id);
    if (!project) throw failure('PROJECT_NOT_FOUND', '项目不存在。');
    return { collection, project };
  }

  _memoryFilePath(collection, projectId = null, directory = null) {
    const base = directory || path.join(collection.path, MEMORY_GATEWAY_DIRECTORY, MEMORY_DIRECTORY);
    const filename = projectId === null || projectId === undefined
      ? COLLECTION_MEMORY_FILE : PROJECT_MEMORY_FILE(String(projectId));
    const parent = directory || (projectId === null || projectId === undefined ? base : path.join(base, MEMORY_PROJECT_DIRECTORY));
    const target = path.join(parent, filename);
    if (!isPathInside(collection.path, target)) throw failure('MEMORY_PATH_UNSAFE', '记忆路径不在项目集合内。');
    return target;
  }

  async _memoryDirectory(collection, projectId = null, { create = false, tighten = true } = {}) {
    const parts = [MEMORY_GATEWAY_DIRECTORY, MEMORY_DIRECTORY];
    if (projectId !== null && projectId !== undefined) parts.push(MEMORY_PROJECT_DIRECTORY);
    let current = collection.path;
    for (const part of parts) {
      current = path.join(current, part);
      if (!isPathInside(collection.path, current)) throw failure('MEMORY_PATH_UNSAFE', '记忆目录越出项目集合。');
      let stat;
      try {
        stat = await fs.lstat(current);
      } catch (error) {
        if (!isMissing(error)) throw failure('MEMORY_PATH_UNSAFE', '记忆目录无法访问。', { cause: error.code });
        if (!create) return null;
        try { await fs.mkdir(current, { mode: 0o700 }); }
        catch (mkdirError) {
          if (mkdirError.code !== 'EEXIST') throw failure('MEMORY_PATH_UNSAFE', '记忆目录无法创建。', { cause: mkdirError.code });
        }
        try { stat = await fs.lstat(current); }
        catch (lstatError) { throw failure('MEMORY_PATH_UNSAFE', '记忆目录创建后无法确认。', { cause: lstatError.code }); }
      }
      if (stat.isSymbolicLink() || !stat.isDirectory()) throw failure('MEMORY_PATH_UNSAFE', '记忆目录不能是符号链接或普通文件。');
      let handle;
      try {
        handle = await fs.open(current, MEMORY_DIRECTORY_FLAGS);
        const opened = await handle.stat();
        if (!opened.isDirectory() || !sameDeviceInode(identityFromStat(stat), identityFromStat(opened))) {
          throw failure('MEMORY_PATH_UNSAFE', '记忆目录已被替换。');
        }
        if (tighten) await handle.chmod(0o700);
        else if (opened.mode & 0o077) throw failure('MEMORY_PATH_UNSAFE', '记忆目录权限过宽。');
      } catch (error) {
        if (error instanceof CollectionStoreError) throw error;
        throw failure('MEMORY_PATH_UNSAFE', '记忆目录权限无法收紧。', { cause: error.code });
      } finally { await handle?.close().catch(() => {}); }
    }
    return current;
  }

  async _memoryFile(file, { allowMissing = true } = {}) {
    let stat;
    try { stat = await fs.lstat(file); }
    catch (error) {
      if (isMissing(error) && allowMissing) return emptyMemory();
      if (isMissing(error)) throw failure('MEMORY_READ_FAILED', '记忆文件不存在。');
      throw failure('MEMORY_READ_FAILED', '记忆文件无法访问。', { cause: error.code });
    }
    if (stat.isSymbolicLink() || !stat.isFile()) throw failure('MEMORY_PATH_UNSAFE', '记忆文件不能是符号链接或目录。');
    let raw;
    let handle;
    try {
      handle = await fs.open(file, MEMORY_FILE_FLAGS);
      const opened = await handle.stat();
      if (!opened.isFile() || opened.nlink !== 1 || !sameDeviceInode(identityFromStat(stat), identityFromStat(opened)) || opened.size > 64 * 1024) {
        throw failure('MEMORY_PATH_UNSAFE', '记忆文件已被替换或内容超出限制。');
      }
      if (opened.mode & 0o077) throw failure('MEMORY_PATH_UNSAFE', '记忆文件权限过宽。');
      raw = await handle.readFile('utf8');
    } catch (error) {
      if (error instanceof CollectionStoreError) throw error;
      throw failure('MEMORY_READ_FAILED', '记忆文件无法读取。', { cause: error.code });
    } finally { await handle?.close().catch(() => {}); }
    let value;
    try { value = JSON.parse(raw); }
    catch { throw failure('MEMORY_INVALID', '记忆文件格式无效。'); }
    if (!value || typeof value !== 'object' || typeof value.instructions !== 'string' || value.instructions.length > MEMORY_MAX_CHARS
      || typeof value.revision !== 'string' || !value.revision
      || !(value.updatedAt === null || typeof value.updatedAt === 'string')) {
      throw failure('MEMORY_INVALID', '记忆文件内容无效。');
    }
    return { instructions: value.instructions, revision: value.revision, updatedAt: value.updatedAt, maxChars: MEMORY_MAX_CHARS };
  }

  async _syncMemoryDirectory(directory) {
    let handle;
    try {
      handle = await fs.open(directory, MEMORY_DIRECTORY_FLAGS);
      await handle.sync();
    } catch (error) {
      // Some supported filesystems do not allow fsync on a directory. The
      // file itself is still fsynced before rename; tolerate only that known
      // portability limitation and surface all other failures.
      if (!['EINVAL', 'ENOTSUP', 'EOPNOTSUPP'].includes(error?.code)) {
        throw failure('MEMORY_WRITE_FAILED', '记忆目录无法持久化。', { cause: error.code });
      }
    } finally {
      if (handle) await handle.close().catch(() => {});
    }
  }

  async _writeMemoryFile(file, directory, value) {
    const temporary = path.join(directory, `.memory-${process.pid}-${randomUUID()}.tmp`);
    let handle;
    try {
      handle = await fs.open(temporary, 'wx', 0o600);
      await handle.chmod(0o600);
      await handle.writeFile(`${JSON.stringify({ instructions: value.instructions, revision: value.revision, updatedAt: value.updatedAt })}\n`, 'utf8');
      await handle.sync();
      await handle.close();
      handle = undefined;
      let existing;
      try { existing = await fs.lstat(file); }
      catch (error) {
        if (!isMissing(error)) throw failure('MEMORY_PATH_UNSAFE', '记忆文件目标无法确认。', { cause: error.code });
      }
      if (existing && (existing.isSymbolicLink() || !existing.isFile())) throw failure('MEMORY_PATH_UNSAFE', '记忆文件目标不能是符号链接或目录。');
      await fs.rename(temporary, file);
      await this._syncMemoryDirectory(directory);
    } catch (error) {
      if (handle) await handle.close().catch(() => {});
      await fs.unlink(temporary).catch(() => {});
      if (error instanceof CollectionStoreError) throw error;
      throw failure('MEMORY_WRITE_FAILED', '记忆文件无法原子写入。', { cause: error.code || error.message });
    }
  }

  async has(id) {
    await this._ready();
    return this._enqueue(() => this._collections.some(item => item.id === id));
  }

  async list() {
    await this._ready();
    return this._enqueue(async () => {
      try { await this._assertCurrentRoot(); }
      catch (error) { this._rootError = errorRecord(error); }
      const collections = [];
      for (const collection of this._collections) {
        const item = publicCollection(collection);
        try {
          await this._assertCollection(collection, { allowInactive: true, allowMissing: true });
        } catch (error) {
          if (!item.error) item.error = errorRecord(error);
        }
        collections.push(item);
      }
      return { root: this._root, collections, ...(this._rootError ? { error: clone(this._rootError) } : {}) };
    });
  }

  // Ordinary conversation roots must never overlap a registered collection,
  // including a root that would contain an existing collection. Keep this
  // check on the collection store queue so a concurrent collection mutation
  // cannot observe half of a registry update.
  async assertPathOutsideCollections(candidate) {
    await this._ready();
    return this._enqueue(async () => {
      const absolute = asAbsolute(candidate, '普通会话根目录');
      this._assertNoNestedCollectionRoots(absolute);
      return absolute;
    });
  }

  async setRoot(root) {
    await this._ready();
    return this._enqueue(async () => {
      const absolute = this._validateRootSyntax(root, 'root');
      await this._rejectSymlinkComponents(absolute);
      const identity = await this._validateRoot(absolute, { allowCreate: false, label: 'root' });
      // An exact recorded root can be selected again without moving its
      // collections. Arbitrary ancestors/descendants remain forbidden.
      this._assertNoNestedCollectionRoots(absolute, { allowCurrentRoot: true });
      this._root = absolute;
      this._rootIdentity = identity;
      this._rootError = null;
      await this._writeRegistry();
      return { root: this._root, collections: this._collections.map(publicCollection) };
    });
  }

  async create({ name, initializeProject = false, mcpServers } = {}) {
    await this._ready();
    return this._enqueue(async () => {
      await this._assertCurrentRoot();
      const collectionName = normalizeName(name, '集合名称');
      const servers = mcpServers === undefined ? undefined : normalizeMcpServerNames(mcpServers);
      const id = idForCollection();
      const collectionPath = path.join(this._root, id);
      if (!isPathInside(this._root, collectionPath)) throw failure('PATH_REPLACED', '集合路径不在当前根目录内。');
      const intent = {
        version: CREATE_INTENT_VERSION,
        id,
        name: collectionName,
        rootPath: this._root,
        rootIdentity: clone(this._rootIdentity),
        collectionPath,
        collectionIdentity: null,
      };
      await this._writeCreateIntent(intent);
      let directoryCreated = false;
      let collection = null;
      try {
        await fs.mkdir(collectionPath, { mode: 0o700 });
        directoryCreated = true;
        const collectionIdentity = await this._readDirectoryIdentity(collectionPath, '集合目录', { access: true });
        intent.collectionIdentity = collectionIdentity;
        await this._writeCreateIntent(intent);
        collection = {
          id,
          name: collectionName,
          path: collectionPath,
          status: 'active',
          createdAt: new Date().toISOString(),
          projects: [],
          ...(servers ? { mcpServers: servers } : {}),
          _guard: {
            rootPath: this._root,
            rootIdentity: clone(this._rootIdentity),
            collectionIdentity,
            projects: {},
          },
        };
        for (const parts of Object.values(PUBLIC_DIRECTORY_NAMES)) {
          const target = path.join(collectionPath, ...parts);
          await fs.mkdir(target, { recursive: false, mode: 0o700 });
          await this._readDirectoryIdentity(target, '集合目录', { access: true });
        }
        if (initializeProject === true) {
          const project = await this._createProjectRecord(collection, collectionName);
          collection.projects.push(project);
          collection._guard.projects[project.id] = project._identity;
        }
        this._collections.push(collection);
        await this._writeRegistry();
        await this._removeCreateIntent(id).catch(() => {});
      } catch (error) {
        // Once _writeRegistry has renamed the new registry, its collection
        // entry may already be durable even if the following directory fsync
        // failed. Keep the in-memory record, directory and intent intact so a
        // later restart can reconcile either committed state safely.
        const commitUncertain = error?.committed === true;
        if (!commitUncertain && collection) this._collections = this._collections.filter((item) => item !== collection);
        let removed = !directoryCreated && !commitUncertain;
        if (!commitUncertain && directoryCreated && intent.collectionIdentity) {
          const cleanup = collection || {
            id,
            name: collectionName,
            path: collectionPath,
            _guard: {
              rootPath: intent.rootPath,
              rootIdentity: clone(intent.rootIdentity),
              collectionIdentity: clone(intent.collectionIdentity),
              projects: {},
            },
          };
          removed = await this._removeUnregisteredCollection(cleanup).catch(() => false);
        }
        if (!commitUncertain && removed) await this._removeCreateIntent(id).catch(() => {});
        if (error instanceof CollectionStoreError) throw error;
        throw failure('COLLECTION_CREATE_FAILED', '项目集合初始化失败。', { cause: error.code || error.message });
      }
      return publicCollection(collection);
    });
  }

  async _removeUnregisteredCollection(collection) {
    try {
      await this._assertDirectoryIdentity(collection._guard.rootPath, collection._guard.rootIdentity, '集合根目录', { access: true });
      await this._assertDirectoryIdentity(collection.path, collection._guard.collectionIdentity, '集合目录', { access: true });
    } catch {
      return false;
    }
    const scanned = await this._scanTree(collection.path, collection._guard.collectionIdentity, { allowRoot: true, maxEntries: Infinity, maxDepth: Infinity });
    await this._deleteScannedTree(scanned, collection);
    return true;
  }

  async _createProjectRecord(collection, projectName) {
    const projectId = idForProject();
    const projectPath = path.join(collection.path, 'projects', projectId);
    if (!isPathInside(path.join(collection.path, 'projects'), projectPath)) throw failure('PATH_REPLACED', '项目路径不在集合内。');
    try { await fs.mkdir(projectPath, { mode: 0o700 }); }
    catch (error) { throw failure('PROJECT_CREATE_FAILED', '项目目录创建失败。', { cause: error.code }); }
    let identity;
    try { identity = await this._readDirectoryIdentity(projectPath, '项目目录', { access: true }); }
    catch (error) {
      await fs.rmdir(projectPath).catch(() => {});
      throw error;
    }
    return { id: projectId, name: projectName, path: projectPath, _identity: identity };
  }

  async addProject(id, { name, ifEmpty = false } = {}) {
    await this._ready();
    return this._enqueue(async () => {
      const collection = await this._find(id);
      await this._assertCollection(collection);
      if (ifEmpty === true && collection.projects.length > 0) return publicProject(collection.projects[0]);
      const projectName = normalizeName(name, '项目名称');
      const project = await this._createProjectRecord(collection, projectName);
      collection.projects.push(project);
      collection._guard.projects[project.id] = project._identity;
      try { await this._writeRegistry(); }
      catch (error) {
        // The registry rename may have committed this project already. Do not
        // remove its directory or roll back memory on an uncertain commit.
        if (error?.committed === true) throw error;
        collection.projects = collection.projects.filter((item) => item !== project);
        delete collection._guard.projects[project.id];
        await fs.rmdir(project.path).catch(() => {});
        throw error;
      }
      return publicProject(project);
    });
  }

  async rename(id, name) {
    await this._ready();
    return this._enqueue(async () => {
      const collection = await this._find(id);
      if (collection.status === 'deleting' || collection.status === 'delete_failed') {
        throw failure('COLLECTION_BUSY', '正在删除的项目集合不能重命名。');
      }
      await this._assertCollection(collection, { allowInactive: true, checkProjects: false });
      collection.name = normalizeName(name, '集合名称');
      await this._writeRegistry();
      return publicCollection(collection);
    });
  }

  async get(id, { allowInactive = false } = {}) {
    await this._ready();
    return this._enqueue(async () => {
      const collection = await this._find(id);
      const allowMissing = allowInactive && (collection.status === 'deleting' || collection.status === 'delete_failed');
      try {
        await this._assertCollection(collection, { allowInactive, allowMissing });
      } catch (error) {
        // A non-active record is safe to inspect during recovery even when its
        // storage path is unavailable or has been substituted. It cannot be
        // used to acquire a live runtime, and finishDelete performs stricter
        // envelope validation before removing anything.
        if (allowInactive && (collection.status === 'deleting' || collection.status === 'delete_failed')) {
          const item = publicCollection(collection);
          if (!item.error) item.error = errorRecord(error);
          return item;
        }
        throw error;
      }
      return publicCollection(collection);
    });
  }

  async setMcpServers(id, mcpServers) {
    await this._ready();
    return this._enqueue(async () => {
      const names = normalizeMcpServerNames(mcpServers);
      const collection = await this._find(id);
      if (collection.status === 'deleting' || collection.status === 'delete_failed') {
        throw failure('COLLECTION_BUSY', '正在删除的项目集合不能修改 MCP 服务器。');
      }
      await this._assertCollection(collection, { allowInactive: true, checkProjects: false });
      collection.mcpServers = names;
      await this._writeRegistry();
      return publicCollection(collection);
    });
  }

  async archive(id) {
    await this._ready();
    return this._enqueue(async () => {
      const collection = await this._find(id);
      if (collection.status === 'archived') return publicCollection(collection);
      if (collection.status !== 'active') throw failure('COLLECTION_BUSY', '当前集合不能归档。', { status: collection.status });
      await this._assertCollection(collection);
      collection.status = 'archived';
      await this._writeRegistry();
      return publicCollection(collection);
    });
  }

  async unarchive(id) {
    await this._ready();
    return this._enqueue(async () => {
      const collection = await this._find(id);
      if (collection.status === 'active') return publicCollection(collection);
      if (collection.status !== 'archived') throw failure('COLLECTION_BUSY', '当前集合不能取消归档。', { status: collection.status });
      await this._assertCollection(collection, { allowInactive: true, checkProjects: false });
      collection.status = 'active';
      collection.error = undefined;
      await this._writeRegistry();
      return publicCollection(collection);
    });
  }

  async usage(id) {
    await this._ready();
    return this._enqueue(async () => {
      const collection = await this._find(id);
      await this._assertCollection(collection, { allowInactive: true, checkProjects: false });
      const scanned = await this._scanTree(collection.path, collection._guard.collectionIdentity, { allowRoot: true });
      return {
        id: collection.id,
        path: collection.path,
        status: collection.status,
        bytes: scanned.bytes,
        files: scanned.files,
        directories: scanned.directories,
        symlinks: scanned.symlinks,
        uniqueFiles: scanned.uniqueFiles,
        hardLinks: scanned.hardLinks,
      };
    });
  }

  async getMemory(collectionId, projectId = null) {
    await this._ready();
    return this._enqueue(async () => {
      const scope = await this._memoryScope(collectionId, projectId, { write: false });
      const directory = await this._memoryDirectory(scope.collection, scope.project?.id ?? null, { create: false });
      if (!directory) return emptyMemory();
      const file = this._memoryFilePath(scope.collection, scope.project?.id ?? null, directory);
      return publicMemory(await this._memoryFile(file));
    });
  }

  async getLegacyMemories(collectionId) {
    await this._ready();
    return this._enqueue(async () => {
      const scope = await this._memoryScope(collectionId, null, { write: false });
      const memories = [];
      for (const project of scope.collection.projects) {
        const directory = await this._memoryDirectory(scope.collection, project.id, { create: false, tighten: false });
        if (!directory) continue;
        const file = this._memoryFilePath(scope.collection, project.id, directory);
        const memory = await this._memoryFile(file);
        if (!memory.instructions) continue;
        memories.push({
          id: project.id,
          name: project.name,
          instructions: memory.instructions,
          revision: memory.revision,
        });
      }
      return memories;
    });
  }

  async setMemory(collectionId, projectId = null, { instructions, revision } = {}) {
    await this._ready();
    return this._enqueue(async () => {
      if (typeof instructions !== 'string' || instructions.length > MEMORY_MAX_CHARS) {
        throw failure('INVALID_MEMORY_INSTRUCTIONS', `记忆内容必须是字符串且不超过 ${MEMORY_MAX_CHARS} 个字符。`);
      }
      if (typeof revision !== 'string' || !revision) {
        throw failure('INVALID_MEMORY_REVISION', '记忆 revision 必须是非空字符串。');
      }
      const scope = await this._memoryScope(collectionId, projectId, { write: true });
      const directory = await this._memoryDirectory(scope.collection, scope.project?.id ?? null, { create: true });
      const file = this._memoryFilePath(scope.collection, scope.project?.id ?? null, directory);
      const current = await this._memoryFile(file);
      if (revision !== current.revision) {
        throw failure('MEMORY_CONFLICT', '记忆已被其他标签页更新，请刷新后重试。', {
          expectedRevision: revision,
          currentRevision: current.revision,
        });
      }
      const next = {
        instructions,
        revision: nextMemoryRevision(current.revision),
        updatedAt: new Date().toISOString(),
      };
      await this._writeMemoryFile(file, directory, next);
      return publicMemory(next);
    });
  }

  async beginDelete(id, confirmName) {
    await this._ready();
    return this._enqueue(async () => {
      const collection = await this._find(id);
      if (confirmName !== collection.name) throw failure('DELETE_CONFIRMATION_REQUIRED', '删除确认名称不匹配。');
      if (collection.status === 'deleting') return publicCollection(collection);
      if (collection.status === 'delete_failed') {
        await this._assertCollection(collection, { allowInactive: true, allowMissing: true, checkProjects: false });
      } else {
        if (!['active', 'archived'].includes(collection.status)) throw failure('COLLECTION_BUSY', '当前集合不能删除。');
        await this._assertCollection(collection, { allowInactive: true, checkProjects: false });
      }
      collection.status = 'deleting';
      collection.error = undefined;
      await this._writeRegistry();
      return publicCollection(collection);
    });
  }

  async markDeleteFailed(id, error) {
    await this._ready();
    return this._enqueue(async () => {
      const collection = await this._find(id);
      if (!['deleting', 'delete_failed'].includes(collection.status)) {
        throw failure('COLLECTION_BUSY', '只有删除中的集合可以记录删除失败。');
      }
      collection.status = 'delete_failed';
      collection.error = errorRecord(error);
      await this._writeRegistry();
      return publicCollection(collection);
    });
  }

  async finishDelete(id) {
    await this._ready();
    return this._enqueue(async () => {
      const collection = await this._find(id);
      if (!['deleting', 'delete_failed'].includes(collection.status)) {
        throw failure('COLLECTION_BUSY', '只有删除中的集合可以完成删除。');
      }

      let bytesFreed = Number(collection.error?.bytesFreed) || 0;
      try {
        await this._assertDirectoryIdentity(collection._guard.rootPath, collection._guard.rootIdentity, '集合根目录', { access: true });
        let collectionExists = true;
        try { await this._assertDirectoryIdentity(collection.path, collection._guard.collectionIdentity, '集合目录', { access: true }); }
        catch (error) {
          if (error.code === 'ROOT_UNAVAILABLE') {
            try { await fs.lstat(collection.path); }
            catch (missingError) {
              if (isMissing(missingError)) collectionExists = false;
              else throw error;
            }
          } else throw error;
        }
        if (collectionExists) {
          const scanned = await this._scanTree(collection.path, collection._guard.collectionIdentity, { allowRoot: true, maxEntries: Infinity, maxDepth: Infinity });
          bytesFreed = scanned.bytes;
          await this._deleteScannedTree(scanned, collection);
          try { await fs.lstat(collection.path); throw failure('DELETE_FAILED', '集合目录删除后仍然存在。'); }
          catch (error) { if (!isMissing(error)) throw error; }
        }

        const index = this._collections.indexOf(collection);
        if (index < 0) throw failure('COLLECTION_NOT_FOUND', '项目集合不存在。');
        this._collections.splice(index, 1);
        try {
          await this._writeRegistry();
        } catch (error) {
          // Keep the record in memory so a caller can retry. The on-disk record
          // remains deleting/delete_failed and finishDelete can reconcile it
          // once the registry becomes writable again.
          this._collections.splice(index, 0, collection);
          collection.status = 'delete_failed';
          collection.error = errorRecord(error, bytesFreed);
          throw error;
        }
        return { deleted: true, id: collection.id, bytesFreed };
      } catch (error) {
        if (error instanceof CollectionStoreError && error.code === 'REGISTRY_WRITE_FAILED') throw error;
        collection.status = 'delete_failed';
        collection.error = errorRecord(error, bytesFreed);
        try { await this._writeRegistry(); } catch { /* preserve the original failure */ }
        throw error;
      }
    });
  }

  async _scanTree(root, expectedRootIdentity, { allowRoot = false, maxEntries = this.maxUsageEntries, maxDepth = MAX_USAGE_DEPTH } = {}) {
    const rootStat = await this._lstatOwnedDirectory(root, expectedRootIdentity, '集合目录');
    const mounts = await readMountTable();
    const rootMount = await mountIdentityForPath(root, mounts);
    const rootIdentity = rootMount ? { ...rootStat, ...rootMount } : rootStat;
    if (expectedRootIdentity.mountId != null && !sameMountIdentity(rootIdentity, expectedRootIdentity)) {
      throw failure('PATH_REPLACED', '集合目录所在挂载身份已改变。');
    }
    for (const mount of mounts) {
      if (isPathInside(root, mount.mountPoint, false)) {
        throw failure('COLLECTION_MOUNT', '集合内存在嵌套挂载点，已停止扫描。', { mountPoint: mount.mountPoint });
      }
    }
    const ownerDevice = String(rootStat.dev);
    const stack = [{ target: root, depth: 0, isRoot: true }];
    const entries = [];
    const seenData = new Set();
    let bytes = 0;
    let files = 0;
    let directories = 0;
    let symlinks = 0;
    let hardLinks = 0;

    while (stack.length) {
      const current = stack.pop();
      if (current.depth > maxDepth) throw failure('USAGE_LIMIT', '集合目录层级超过用量扫描上限。');
      let stat;
      try { stat = await fs.lstat(current.target); }
      catch (error) { throw failure('USAGE_FAILED', '集合用量扫描失败。', { cause: error.code }); }
      if (stat.isSymbolicLink()) {
        if (current.isRoot) throw failure('PATH_REPLACED', '集合目录不能是符号链接。');
        symlinks += 1;
        files += 1;
        const key = `${stat.dev}:${stat.ino}`;
        if (!seenData.has(key)) { seenData.add(key); bytes += stat.size; }
        entries.push({ ...current, stat, type: 'symlink' });
        continue;
      }
      if (String(stat.dev) !== ownerDevice) throw failure('COLLECTION_MOUNT', '集合中包含不同挂载点，已停止扫描。');
      if (current.isRoot && !allowRoot) throw failure('USAGE_FAILED', '集合根目录扫描参数无效。');
      if (stat.isDirectory()) {
        directories += 1;
        entries.push({ ...current, stat, type: 'directory' });
        let children;
        try { children = await fs.readdir(current.target, { withFileTypes: true }); }
        catch (error) { throw failure('USAGE_FAILED', '集合目录读取失败。', { cause: error.code }); }
        if (entries.length + children.length > maxEntries) throw failure('USAGE_LIMIT', '集合文件数量超过用量扫描上限，请清理文件后重试。', { maxEntries });
        for (let index = children.length - 1; index >= 0; index -= 1) {
          const entry = children[index];
          const target = path.join(current.target, entry.name);
          if (!isPathInside(root, target)) throw failure('PATH_REPLACED', '集合目录遍历越界。');
          stack.push({ target, depth: current.depth + 1, isRoot: false });
        }
        continue;
      }
      files += 1;
      const key = `${stat.dev}:${stat.ino}`;
      if (seenData.has(key)) hardLinks += 1;
      else { seenData.add(key); bytes += stat.size; }
      entries.push({ ...current, stat, type: 'file' });
      if (entries.length > maxEntries) throw failure('USAGE_LIMIT', '集合文件数量超过用量扫描上限，请清理文件后重试。', { maxEntries });
    }
    return { root, entries, bytes, files, directories, symlinks, uniqueFiles: seenData.size, hardLinks };
  }

  async _lstatOwnedDirectory(target, expectedIdentity, label) {
    let stat;
    try { stat = await fs.lstat(target); }
    catch (error) {
      if (isMissing(error)) throw failure('ROOT_UNAVAILABLE', `${label} 不存在。`);
      throw failure('USAGE_FAILED', `${label} 无法访问。`, { cause: error.code });
    }
    if (stat.isSymbolicLink() || !stat.isDirectory()) throw failure('PATH_REPLACED', `${label} 不是受保护的目录。`);
    if (!sameDeviceInode(stat, expectedIdentity)) throw failure('PATH_REPLACED', `${label} 身份已改变。`);
    if (expectedIdentity.mountId != null) {
      const mount = await mountIdentityForPath(target);
      const actualIdentity = mount ? { ...stat, ...mount } : stat;
      if (!sameMountIdentity(actualIdentity, expectedIdentity)) {
        throw failure('PATH_REPLACED', `${label} 所在挂载身份已改变。`);
      }
    }
    return stat;
  }

  async _deleteScannedTree(scanned, collection) {
    // A second complete scan is the preflight that catches a nested mount or
    // an unexpected replacement before any entry is removed.
    const preflight = await this._scanTree(collection.path, collection._guard.collectionIdentity, { allowRoot: true, maxEntries: Infinity, maxDepth: Infinity });
    const entries = preflight.entries.slice().sort((left, right) => right.depth - left.depth);
    for (const entry of entries) {
      if (entry.isRoot) continue;
      let stat;
      try { stat = await fs.lstat(entry.target); }
      catch (error) {
        if (isMissing(error)) continue;
        throw failure('DELETE_FAILED', '删除集合内容时读取失败。', { cause: error.code });
      }
      if (entry.type === 'directory') {
        if (stat.isSymbolicLink() || !stat.isDirectory() || String(stat.dev) !== String(preflight.entries[0].stat.dev)) {
          throw failure('PATH_REPLACED', '集合目录内容发生变化，已停止删除。');
        }
        try {
          const children = await fs.readdir(entry.target);
          if (children.length) throw failure('DELETE_FAILED', '集合目录内容在删除过程中发生变化。');
          await fs.rmdir(entry.target);
        } catch (error) {
          if (error instanceof CollectionStoreError) throw error;
          throw failure('DELETE_FAILED', '集合目录删除失败。', { cause: error.code });
        }
      } else {
        if (entry.type === 'symlink' && !stat.isSymbolicLink()) throw failure('PATH_REPLACED', '集合符号链接发生变化，已停止删除。');
        if (entry.type === 'file' && (stat.isSymbolicLink() || stat.isDirectory())) throw failure('PATH_REPLACED', '集合文件发生变化，已停止删除。');
        try { await fs.unlink(entry.target); }
        catch (error) {
          if (isMissing(error)) continue;
          throw failure('DELETE_FAILED', '集合文件删除失败。', { cause: error.code });
        }
      }
    }
    await this._assertDirectoryIdentity(collection._guard.rootPath, collection._guard.rootIdentity, '集合根目录', { access: true });
    const rootStat = await fs.lstat(collection.path).catch((error) => {
      if (isMissing(error)) return null;
      throw failure('DELETE_FAILED', '集合目录删除后无法确认状态。', { cause: error.code });
    });
    if (!rootStat) return;
    const currentRootMount = await mountIdentityForPath(collection.path);
    const currentRootIdentity = currentRootMount ? { ...rootStat, ...currentRootMount } : rootStat;
    if (rootStat.isSymbolicLink() || !rootStat.isDirectory() || !sameIdentity(currentRootIdentity, collection._guard.collectionIdentity)) {
      throw failure('PATH_REPLACED', '集合目录身份发生变化，拒绝删除。');
    }
    let children;
    try { children = await fs.readdir(collection.path); }
    catch (error) { throw failure('DELETE_FAILED', '集合目录删除后无法复核。', { cause: error.code }); }
    if (children.length) throw failure('DELETE_FAILED', '集合目录仍有未删除内容。');
    try { await fs.rmdir(collection.path); }
    catch (error) { throw failure('DELETE_FAILED', '集合根目录删除失败。', { cause: error.code }); }
  }
}

export const COLLECTION_STORE_REGISTRY_FILE = REGISTRY_FILE;
