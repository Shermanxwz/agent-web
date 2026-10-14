import fs from 'node:fs/promises';
import { constants } from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

function failure(code, message, status = 400) { return Object.assign(new Error(message), { code, status }); }

// Collection IDs stay unchanged. Ownership comes from the local registry,
// never from a caller-provided host hint. Changing the default does not move data.
export class CollectionLocations {
  constructor({ local, remote = null, stateDir }) {
    this.local = local; this.remote = remote;
    this.file = path.join(stateDir, 'collection-location.json');
    this.location = remote ? 'remote' : 'local';
    this.remoteInventory = null;
    this.remoteRead = null;
    this.queue = Promise.resolve();
  }

  async init() {
    let handle;
    try {
      handle = await fs.open(this.file, constants.O_RDONLY | constants.O_NOFOLLOW);
      const stat = await handle.stat();
      if (!stat.isFile() || stat.size > 4096) throw failure('COLLECTION_LOCATION_INVALID', '集合位置设置无效。', 500);
      const value = JSON.parse(await handle.readFile('utf8'));
      if (value.version !== 1 || !['local', 'remote'].includes(value.location)) throw failure('COLLECTION_LOCATION_INVALID', '集合位置设置无效。', 500);
      // Removing a remote configuration must not silently change its default.
      this.location = value.location;
    } catch (error) { if (error.code !== 'ENOENT') throw error; }
    finally { await handle?.close(); }
  }

  target(location = this.location) {
    if (!['local', 'remote'].includes(location)) throw failure('COLLECTION_LOCATION_INVALID', '请选择本机服务器或远程开发机。');
    if (location === 'remote' && !this.remote) throw failure('COLLECTION_REMOTE_NOT_CONFIGURED', '尚未配置远程开发机。', 503);
    return location;
  }

  async ownsLocal(id) { return this.local.store.has(id); }

  assertLocalNativePath(candidate) {
    if (!this.remote?.localMount || typeof candidate !== 'string') return;
    const relative = path.relative(this.remote.localMount, path.resolve(candidate));
    if (relative === '' || (!relative.startsWith('..' + path.sep) && relative !== '..' && !path.isAbsolute(relative))) {
      throw failure('COLLECTION_LOCAL_MOUNT_UNSUPPORTED', '该路径是远程挂载，请改选远程开发机上的原生路径。');
    }
  }

  async assertPathOutsideCollections(candidate) {
    await this.local.store.assertPathOutsideCollections(candidate);
    if (this.remote) await this.remote.assertPathOutsideCollections(candidate);
  }

  async list() {
    const local = await this.local.list();
    let remote = null, remoteError = null;
    if (this.remote) {
      try {
        // Tabs share one inventory read, but not their event streams. A busy
        // development host needs the normal read budget, not a 4s deadline.
        if (!this.remoteRead) {
          const task = this.remote.requestBackend('/api/collections', { timeoutMs: 15_000 });
          this.remoteRead = task;
          task.finally(() => { if (this.remoteRead === task) this.remoteRead = null; }).catch(() => {});
        }
        remote = await this.remoteRead;
        this.remoteInventory = remote;
      }
      catch (error) { remoteError = { code: error.code, message: error.message }; remote = this.remoteInventory; }
    }
    const locations = [{ id: 'local', root: local.root, available: true, capabilities: local.capabilities, ...(local.error ? { error: local.error } : {}) }];
    if (this.remote) locations.push({ id: 'remote', root: remote?.root || this.remote.remoteRoot || '', available: !remoteError, capabilities: remote?.capabilities || { supported: false }, ...(remoteError || remote?.error ? { error: remoteError || remote.error } : {}) });
    const collections = [
      ...local.collections.map(item => ({ ...item, location: 'local', available: true })),
      ...(remote?.collections || []).map(item => ({ ...item, location: 'remote', available: !remoteError })),
    ];
    const ids = new Set();
    for (const item of collections) {
      if (ids.has(item.id)) throw failure('COLLECTION_LOCATION_CONFLICT', '两台机器存在相同集合标识，请先解决注册表冲突。', 409);
      ids.add(item.id);
    }
    const selected = locations.find(item => item.id === this.location);
    return { root: selected?.root || '', location: this.location, locations, collections,
      partial: Boolean(remoteError), capabilities: { supported: locations.some(item => item.available && item.capabilities?.supported) } };
  }

  async setRoot(root, location = this.location) {
    const task = this.queue.then(async () => {
      this.target(location);
      if (location === 'remote') {
        await this.remote.syncControl();
        this.remoteInventory = await this.remote.requestBackend('/api/collections/settings', { method: 'PATCH', body: { root, location: 'local' } });
      } else {
        this.assertLocalNativePath(root);
        await this.local.store.setRoot(root);
      }
      const temporary = `${this.file}.${randomUUID()}.tmp`;
      try {
        await fs.writeFile(temporary, JSON.stringify({ version: 1, location }) + '\n', { flag: 'wx', mode: 0o600 });
        await fs.rename(temporary, this.file);
      } finally { await fs.unlink(temporary).catch(() => {}); }
      this.location = location;
    });
    this.queue = task.catch(() => {});
    await task;
    return this.list();
  }
}
