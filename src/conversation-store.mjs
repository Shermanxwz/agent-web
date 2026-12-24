import { removeOwnedLocalTree } from './local-tree-removal.mjs';
import fs from 'node:fs/promises';
import { constants as fsConstants } from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

const SETTINGS_VERSION = 1;
const SETTINGS_FILE = 'conversation-settings.json';
const SANDBOX_DIR_NAME = '.sandbox';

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

  sandboxRootPath() {
    const root = absolutePath(this.root || this.defaultRoot, '普通会话根目录');
    return path.join(root, SANDBOX_DIR_NAME);
  }

  async createSandboxDirectory({ allocationId = null } = {}) {
    if (allocationId !== null && !/^[A-Za-z0-9_-]{1,100}$/.test(allocationId)) {
      throw failure('SANDBOX_DIRECTORY_CREATE_FAILED', '无效的沙箱目录标识。', 400);
    }
    await this._ready();
    return this._enqueue(async () => {
      const root = absolutePath(this.root, '普通会话根目录');
      await this._assertAllowedRoot(root);
      await ensureDirectory(root);
      const sandboxRoot = path.join(root, SANDBOX_DIR_NAME);
      await ensureDirectory(sandboxRoot, '沙箱会话根目录');
      let target = '', created = false;
      try {
        if (allocationId) {
          target = path.join(sandboxRoot, `sandbox-${allocationId}`);
          try { await fs.mkdir(target, { mode: 0o700 }); created = true; }
          catch (error) { if (error.code !== 'EEXIST') throw error; }
          await rejectSymlinkComponents(target);
          const stat = await fs.lstat(target);
          if (!stat.isDirectory() || stat.isSymbolicLink() || stat.dev !== (await fs.stat(sandboxRoot)).dev) {
            throw new Error('Unsafe sandbox allocation');
          }
        } else {
          target = await fs.mkdtemp(path.join(sandboxRoot, 'sandbox-'));
          created = true;
        }
        await fs.chmod(target, 0o700);
        return { path: target, sandboxRoot, root };
      } catch (error) {
        if (created) {
          try { await fs.rmdir(target); } catch { /* an uncertain allocation stays for inspection */ }
        }
        throw failure('SANDBOX_DIRECTORY_CREATE_FAILED', '沙箱会话工作目录无法创建。', 503, { cause: error.code });
      }
    });
  }

  async removeSandboxDirectory(target) {
    await this._ready();
    if (!target || typeof target !== 'string') return false;
    const candidate = absolutePath(target, '沙箱会话目录');
    return this._enqueue(async () => {
      const root = absolutePath(this.root, '普通会话根目录');
      const sandboxRoot = path.join(root, SANDBOX_DIR_NAME);
      await rejectSymlinkComponents(sandboxRoot);
      let rootStat;
      try { rootStat = await fs.lstat(sandboxRoot); } catch (error) { if (isMissing(error)) return true; throw error; }
      if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) return false;
      const base = path.basename(candidate);
      if (path.dirname(candidate) !== sandboxRoot || !/^sandbox-[A-Za-z0-9_-]+$/.test(base)) {
        return false;
      }
      let targetStat;
      try { targetStat = await fs.lstat(candidate); } catch (error) { if (isMissing(error)) return true; throw error; }
      if (targetStat.isSymbolicLink() || !targetStat.isDirectory() || targetStat.dev !== rootStat.dev) {
        return false;
      }
      await removeOwnedLocalTree(candidate);
      return true;
    });
  }

  async cleanupOrdinaryDirectoryOnDelete(target) {
    await this._ready();
    if (!target || typeof target !== 'string') return false;
    const candidate = absolutePath(target, '普通会话目录');
    return this._enqueue(async () => {
      const root = absolutePath(this.root, '普通会话根目录');
      await rejectSymlinkComponents(root);
      let rootStat;
      try { rootStat = await fs.lstat(root); } catch (error) { if (isMissing(error)) return false; throw error; }
      if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) return false;
      const base = path.basename(candidate);
      if (path.dirname(candidate) !== root || !/^conversation-[A-Za-z0-9_-]+$/.test(base)) {
        return false;
      }
      let targetStat;
      try { targetStat = await fs.lstat(candidate); } catch (error) { if (isMissing(error)) return true; throw error; }
      if (targetStat.isSymbolicLink() || !targetStat.isDirectory() || targetStat.dev !== rootStat.dev) {
        return false;
      }
      try {
        await fs.lstat(path.join(candidate, '.git'));
        return false;
      } catch (error) {
        if (!isMissing(error)) return false;
      }
      const uploadsDir = path.join(candidate, '.cweb-uploads');
      try {
        const upStat = await fs.lstat(uploadsDir);
        if (!upStat.isSymbolicLink() && upStat.isDirectory() && upStat.dev === rootStat.dev) {
          const uploadEntries = await fs.readdir(uploadsDir).catch(() => []);
          for (const sub of uploadEntries) {
            const subPath = path.join(uploadsDir, sub);
            const subStat = await fs.lstat(subPath).catch(() => null);
            if (subStat && !subStat.isSymbolicLink() && subStat.isDirectory()) {
              await this.removeIfEmpty(subPath).catch(() => false);
            }
          }
          await this.removeIfEmpty(uploadsDir).catch(() => false);
        }
      } catch (error) {
        if (!isMissing(error)) return false;
      }
      return this.removeIfEmpty(candidate);
    });
  }
}

export const CONVERSATION_SETTINGS_FILE = SETTINGS_FILE;
