import fs from 'node:fs/promises';
import { constants as fsConstants } from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

const SETTINGS_VERSION = 1;
const SETTINGS_FILE = 'conversation-settings.json';

function failure(code, message, status = 409, details = undefined) {
  const error = Object.assign(new Error(message), { code, status });
  if (details !== undefined) error.details = details;
  return error;
}

function isMissing(error) {
  return error?.code === 'ENOENT' || error?.code === 'ENOTDIR';
}

function absolutePath(value, label = 'root') {
  if (typeof value !== 'string' || value.length === 0 || value.includes('\0') || !path.isAbsolute(value)) {
    throw failure('CONVERSATION_ROOT_INVALID', `${label} 必须是绝对路径。`, 400);
  }
  const resolved = path.resolve(value);
  if (resolved === path.parse(resolved).root) {
    throw failure('CONVERSATION_ROOT_INVALID', `${label} 不能是系统根目录。`, 400);
  }
  return resolved;
}

async function rejectSymlinkComponents(target) {
  let current = target;
  while (true) {
    try {
      if ((await fs.lstat(current)).isSymbolicLink()) {
        throw failure('CONVERSATION_ROOT_INVALID', '普通会话根目录不能包含符号链接。', 400);
      }
    } catch (error) {
      if (!isMissing(error)) throw error;
    }
    const parent = path.dirname(current);
    if (parent === current) return;
    current = parent;
  }
}

async function ensureDirectory(target, label = '普通会话根目录') {
  await rejectSymlinkComponents(target);
  try {
    await fs.mkdir(target, { recursive: true, mode: 0o700 });
  } catch (error) {
    throw failure('CONVERSATION_ROOT_UNAVAILABLE', `${label} 无法创建。`, 503, { cause: error.code });
  }
  let stat;
  try { stat = await fs.lstat(target); }
  catch (error) { throw failure('CONVERSATION_ROOT_UNAVAILABLE', `${label} 无法读取。`, 503, { cause: error.code }); }
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw failure('CONVERSATION_ROOT_INVALID', `${label} 必须是普通目录。`, 400);
  }
  try {
    await fs.access(target, fsConstants.W_OK | fsConstants.X_OK);
  } catch (error) {
    throw failure('CONVERSATION_ROOT_UNAVAILABLE', `${label} 不可写。`, 503, { cause: error.code });
  }
  return stat;
}

async function atomicWrite(file, value) {
  const temporary = `${file}.tmp-${process.pid}-${randomUUID()}`;
  try {
    await fs.writeFile(temporary, `${JSON.stringify(value)}\n`, { mode: 0o600, flag: 'wx' });
    await fs.rename(temporary, file);
    try { await fs.chmod(file, 0o600); } catch { /* best effort on non-POSIX filesystems */ }
  } catch (error) {
    try { await fs.rm(temporary, { force: true }); } catch { /* preserve the write error */ }
    throw failure('CONVERSATION_SETTINGS_WRITE_FAILED', '普通会话设置无法持久化。', 503, { cause: error.code });
  }
}

export class ConversationStore {
  constructor({ stateDir, defaultRoot, pathGuard = null } = {}) {
    this.stateDir = absolutePath(stateDir, 'stateDir');
    this.settingsFile = path.join(this.stateDir, SETTINGS_FILE);
    this.defaultRoot = absolutePath(defaultRoot, 'defaultRoot');
    this.pathGuard = typeof pathGuard === 'function' ? pathGuard : null;
    this.root = null;
    this.initialized = false;
    this.initializing = null;
    this.queue = Promise.resolve();
  }

  async init() {
    if (this.initialized) return this;
    if (this.initializing) return this.initializing;
    this.initializing = this._init();
    try { await this.initializing; return this; }
    catch (error) { this.initializing = null; throw error; }
  }

  async _init() {
    try {
      let value;
      try { value = JSON.parse(await fs.readFile(this.settingsFile, 'utf8')); }
      catch (error) {
        if (isMissing(error)) throw error;
        throw failure('CONVERSATION_SETTINGS_INVALID', '普通会话设置不是有效 JSON。', 500, { cause: error.code || error.name });
      }
      if (value?.version !== SETTINGS_VERSION || typeof value.root !== 'string') {
        throw failure('CONVERSATION_SETTINGS_INVALID', '普通会话设置格式无效。', 500);
      }
      this.root = absolutePath(value.root, '普通会话根目录');
      await rejectSymlinkComponents(this.root);
      await this._assertAllowedRoot(this.root);
    } catch (error) {
      if (!isMissing(error)) throw error;
      this.root = this.defaultRoot;
      await rejectSymlinkComponents(this.root);
      await this._assertAllowedRoot(this.root);
    }
    this.initialized = true;
    return this;
  }

  async _ready() {
    if (!this.initialized) await this.init();
    return this;
  }

  _enqueue(task) {
    const run = this.queue.then(task);
    this.queue = run.catch(() => {});
    return run;
  }

  async get() {
    await this._ready();
    return { root: this.root };
  }

  async _assertAllowedRoot(candidate) {
    if (this.pathGuard) await this.pathGuard(candidate);
    return candidate;
  }

  async setRoot(value) {
    await this._ready();
    return this._enqueue(async () => {
      const candidate = absolutePath(value, '普通会话根目录');
      await this._assertAllowedRoot(candidate);
      await ensureDirectory(candidate);
      await atomicWrite(this.settingsFile, { version: SETTINGS_VERSION, root: candidate });
      this.root = candidate;
      return { root: candidate };
    });
  }

  async createDirectory() {
    await this._ready();
    return this._enqueue(async () => {
      const root = absolutePath(this.root, '普通会话根目录');
      await this._assertAllowedRoot(root);
      await ensureDirectory(root);
      let target = '';
      try {
        target = await fs.mkdtemp(path.join(root, 'conversation-'));
        await fs.chmod(target, 0o700);
        return { path: target, root };
      } catch (error) {
        if (target) {
          try { await fs.rmdir(target); } catch { /* an uncertain allocation stays for inspection */ }
        }
        throw failure('CONVERSATION_DIRECTORY_CREATE_FAILED', '普通会话工作目录无法创建。', 503, { cause: error.code });
      }
    });
  }

  async removeIfEmpty(target) {
    const candidate = absolutePath(target, '普通会话目录');
    try {
      const entries = await fs.readdir(candidate);
      if (entries.length) return false;
      await fs.rmdir(candidate);
      return true;
    } catch (error) {
      if (isMissing(error)) return true;
      if (error.code === 'ENOTEMPTY' || error.code === 'EEXIST') return false;
      throw error;
    }
  }
}

export const CONVERSATION_SETTINGS_FILE = SETTINGS_FILE;
