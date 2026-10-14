import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs/promises';
import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { CollectionStore, normalizeMcpServerNames } from './collection-store.mjs';
import { createCollectionRuntime, getCapabilities } from './collection-runtime.mjs';
import { listCodexMcpServers, readCodexMcpServers } from './mcp-servers.mjs';
import { OwnerAuth } from './owner-auth.mjs';

export const collectionContext = new AsyncLocalStorage();

export function runtimeState() {
  return { fatalCodexError: null, restartTimer: null, restartAttempt: 0,
    bootId: randomUUID(), startedAt: Date.now(), plans: new Map(), dedupe: new Map(), turns: new Set() };
}

function sourceCodexHome() {
  return path.resolve(process.env.CODEX_HOME || path.join(os.homedir(), '.codex'));
}

function failure(code, message, status = 409) {
  return Object.assign(new Error(message), { code, status });
}

async function waitForStop(promise, phase, timeoutMs) {
  let timer;
  try {
    await Promise.race([
      Promise.resolve(promise),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(failure('COLLECTION_STOP_TIMEOUT',
          `等待集合${phase}超时；数据未删除，可稍后重试。`, 503)), timeoutMs);
      }),
    ]);
  } finally { clearTimeout(timer); }
}

function referencesCollection(target, collectionPath) {
  const pathname = target.endsWith(' (deleted)') ? target.slice(0, -10) : target;
  return pathname === collectionPath || pathname.startsWith(`${collectionPath}${path.sep}`);
}

// Stopping the owned namespace does not close file descriptors opened by a
// separate host process. Refuse to unlink while a visible process still holds
// a collection path, so a successful response does not conceal retained disk
// blocks or an active working directory. This is a pre-delete guard, not a
// claim that external processes or filesystem snapshots are under our control.
async function assertNoExternalReferences(collectionPath) {
  if (process.platform !== 'linux') return;
  let canonical;
  try { canonical = await fs.realpath(collectionPath); }
  catch (error) { if (error.code === 'ENOENT') return; throw error; }
  const pids = (await fs.readdir('/proc')).filter((entry) => /^[0-9]+$/.test(entry));
  for (const pid of pids) {
    const directory = `/proc/${pid}`;
    const links = ['cwd', 'root'];
    const descriptors = await fs.readdir(`${directory}/fd`).catch(() => []);
    links.push(...descriptors.map((descriptor) => `fd/${descriptor}`));
    for (const link of links) {
      const target = await fs.readlink(`${directory}/${link}`).catch(() => '');
      if (referencesCollection(target, canonical)) {
        throw failure('COLLECTION_OPEN_REFERENCES',
          `集合仍被设备上的进程 ${pid} 使用。请关闭该进程后重试，集合文件尚未删除。`);
      }
    }
  }
}

// The registry owns identities; this host owns live processes and request
// leases. A deleting collection cannot acquire another process or write lease.
export class CollectionHost {
  constructor({ config, codexOptions, wire, onStop, runtimeFactory = createCollectionRuntime,
    capabilityProbe = getCapabilities, stopTimeoutMs = 30_000,
    ownerAuth = new OwnerAuth({ sourceCodexHome: sourceCodexHome(), codexBin: codexOptions.codexBin }) }) {
    this.config = config;
    this.options = codexOptions;
    this.wire = wire;
    this.onStop = onStop;
    this.runtimeFactory = runtimeFactory;
    this.capabilityProbe = capabilityProbe;
    this.stopTimeoutMs = stopTimeoutMs;
    // One instance shares the owner refresh and sync timers across collections.
    this.ownerAuth = ownerAuth;
    this.store = new CollectionStore({ stateDir: config.stateDir, defaultRoot: config.collectionRoot });
    this.runtimes = new Map();
    this.operations = new Map();
    this.closing = false;
  }

  async init() { await this.store.init(); }

  async capabilities() { return this.capabilityProbe(); }

  mcpCliOptions() { return { codexBin: this.options.codexBin, codexHome: sourceCodexHome() }; }

  async mcpServers() { return listCodexMcpServers(this.mcpCliOptions()); }

  // Names already stored on the collection may stay even if this host no
  // longer lists them, so a removed server can always be unchecked. A new
  // name must be bound on this host right now.
  async mcpChoice(value, known = []) {
    const names = normalizeMcpServerNames(value);
    const added = names.filter((name) => !known.includes(name));
    if (added.length) {
      const available = new Set((await readCodexMcpServers(this.mcpCliOptions())).map((server) => server.name));
      if (added.some((name) => !available.has(name))) {
        throw failure('MCP_SERVER_UNAVAILABLE', '所选 MCP 服务器不在这台主机上，请刷新列表后重试。', 400);
      }
    }
    return names;
  }

  busy(scope) { return scope.requests.size > 0 || scope.state.turns.size > 0; }

  // A running turn or an in-flight request must finish on the old choice. An
  // idle runtime is stopped now and starts with the new choice on next use.
  async setMcpServers(id, value) {
    return this.exclusive(id, async () => {
      const current = await this.store.get(id, { allowInactive: true });
      const names = await this.mcpChoice(value, current.mcpServers || []);
      const collection = await this.store.setMcpServers(id, names);
      const scope = this.runtimes.get(id);
      if (!scope) return { collection, runtime: 'none' };
      if (this.busy(scope)) {
        scope.mcpRestartPending = true;
        return { collection, runtime: 'pending' };
      }
      await this.stop(id);
      return { collection, runtime: 'stopped' };
    });
  }

  // Called when official activity ends. A choice deferred by a running turn
  // applies once nothing is running, so it cannot wait for an unrelated stop.
  async applyPendingMcpChoice(id) {
    const scope = this.runtimes.get(id);
    if (!scope?.mcpRestartPending || this.busy(scope) || this.operations.has(id)) return false;
    return this.exclusive(id, async () => {
      if (this.runtimes.get(id) !== scope || this.busy(scope)) return false;
      await this.stop(id);
      return true;
    });
  }

  async list() {
    const inventory = await this.store.list();
    return { ...inventory, capabilities: await this.capabilities(),
      collections: inventory.collections.map((item) => ({ ...item,
        running: Boolean(this.runtimes.get(item.id)?.client?.isReady()),
        busy: this.operations.has(item.id),
      })) };
  }

  async exclusive(id, fn) {
    if (this.operations.has(id)) throw failure('COLLECTION_BUSY', '该集合正在执行其他管理操作，请稍后重试。');
    const operation = Promise.resolve().then(fn);
    this.operations.set(id, operation);
    try { return await operation; }
    finally { if (this.operations.get(id) === operation) this.operations.delete(id); }
  }

  async context(collectionId, projectId) {
    if (this.closing) throw failure('GATEWAY_STOPPING', '服务正在重启。', 503);
    if (this.operations.has(collectionId)) throw failure('COLLECTION_BUSY', '集合正在归档或删除，请稍后重试。');
    const collectionOnly = projectId === undefined || projectId === null || projectId === '';
    let collection = await this.store.get(collectionId);
    let project = collectionOnly ? collection.projects[0] : collection.projects.find((item) => item.id === projectId);
    if (!project) throw failure('PROJECT_NOT_FOUND', '请先选择集合中的一个项目。', 404);
    let scope = this.runtimes.get(collectionId);
    if (!scope) {
      const capability = await this.capabilities();
      if (!capability.supported) throw failure('COLLECTION_ISOLATION_UNAVAILABLE', capability.message || '此设备不支持所需的系统隔离。', 503);
      // A complete archive/delete may have happened during the capability
      // probe. Re-read authoritative state before publishing a live runtime.
      collection = await this.store.get(collectionId);
      project = collectionOnly ? collection.projects[0] : collection.projects.find((item) => item.id === projectId);
      if (!project) throw failure('PROJECT_NOT_FOUND', '请先选择集合中的一个项目。', 404);
      // Recheck after awaits: concurrent tabs may have created this runtime.
      if (this.operations.has(collectionId) || this.closing) throw failure('COLLECTION_BUSY', '集合状态已改变，请刷新后重试。');
      scope = this.runtimes.get(collectionId);
      if (!scope) {
        if (this.runtimes.size >= this.config.collectionMaxActive) {
          throw failure('COLLECTION_RUNTIME_LIMIT', `同时运行的集合已达到 ${this.config.collectionMaxActive} 个。请先归档不使用的集合。`, 429);
        }
        scope = { collection, state: runtimeState(), requests: new Set(), threads: new Map(), closing: false, client: null, mcpRestartPending: false };
        this.runtimes.set(collectionId, scope);
        scope.starting = this.start(scope);
      }
    }
    await scope.starting;
    if (scope.closing || this.operations.has(collectionId)) throw failure('COLLECTION_BUSY', '集合已停止接受新的开发操作。');
    // The runtime is shared across all projects. Refresh its authoritative
    // collection inventory on every context acquisition so collection-only
    // event/list filtering sees projects added after the process started.
    scope.collection = collection;
    return { ...scope, collection, runtime: scope, project, collectionOnly };
  }

  async start(scope) {
    try {
      scope.client = await this.runtimeFactory({ collection: scope.collection,
        codexOptions: { ...this.options, cwd: scope.collection.projectsPath || path.join(scope.collection.path, 'projects') },
        sourceCodexHome: sourceCodexHome(),
        ownerAuth: this.ownerAuth,
      });
      this.wire(scope.client, scope);
    } catch (error) {
      if (this.runtimes.get(scope.collection.id) === scope) this.runtimes.delete(scope.collection.id);
      throw error;
    }
  }

  async run(scope, req, res, fn) {
    const runtime = scope.runtime;
    if (runtime.closing || this.operations.has(scope.collection.id)) throw failure('COLLECTION_BUSY', '集合已停止接受新的开发操作。');
    let release;
    const lease = { req, res, done: new Promise((resolve) => { release = resolve; }) };
    runtime.requests.add(lease);
    try { return await collectionContext.run(scope, fn); }
    finally { runtime.requests.delete(lease); release(); }
  }

  async stop(id) {
    const scope = this.runtimes.get(id);
    if (!scope) return;
    scope.closing = true;
    clearTimeout(scope.state.restartTimer);
    this.onStop?.(scope);
    const leases = [...scope.requests];
    for (const lease of leases) { lease.req.destroy(); lease.res.destroy(); }
    try {
      await waitForStop(scope.starting, '运行时启动', this.stopTimeoutMs);
      if (scope.client?.closeAsync) await waitForStop(scope.client.closeAsync(), '进程退出', this.stopTimeoutMs);
      else if (scope.client) throw failure('COLLECTION_STOP_UNSUPPORTED', '运行环境无法确认进程已退出，未删除任何文件。', 503);
      await waitForStop(Promise.all(leases.map((lease) => lease.done)), '请求结束', this.stopTimeoutMs);
    } catch (error) {
      // Retain the handle so retry/shutdown can still reap the process.
      throw error;
    }
    scope.client?.releaseOwnerAuth?.();
    scope.state.plans.clear(); scope.state.dedupe.clear();
    this.runtimes.delete(id);
  }

  async archive(id) {
    return this.exclusive(id, async () => {
      await this.store.get(id);
      await this.stop(id);
      return this.store.archive(id);
    });
  }

  async delete(id, confirmName) {
    return this.exclusive(id, async () => {
      let collection;
      try { collection = await this.store.beginDelete(id, confirmName); }
      catch (error) {
        // A lost successful HTTP response must remain safely retryable without
        // retaining deleted names or a growing tombstone history.
        if (error.code === 'COLLECTION_NOT_FOUND' && /^c-[0-9a-f-]{36}$/i.test(id)) {
          return { deleted: true, id, bytesFreed: 0, alreadyAbsent: true };
        }
        throw error;
      }
      try {
        await this.stop(id);
        await assertNoExternalReferences(collection.path);
        return await this.store.finishDelete(id);
      } catch (error) {
        if (this.store.markDeleteFailed) await this.store.markDeleteFailed(id, error);
        throw error;
      }
    });
  }

  async close() {
    this.closing = true;
    // Management operations already in progress must finish before shutdown.
    await Promise.allSettled([...this.operations.values()]);
    const results = await Promise.allSettled([...this.runtimes.keys()].map((id) => this.stop(id)));
    for (const result of results) if (result.status === 'rejected') console.error(`Collection shutdown failed: ${result.reason.message}`);
    this.ownerAuth.close();
  }
}

export function scopedConfig(base) {
  return new Proxy({}, { get(_target, key) {
    const scope = collectionContext.getStore();
    if (scope?.collection) {
      if (key === 'workspace') return scope.project?.path || scope.collection.path;
      if (key === 'stateDir') return path.join(scope.collection.path, '.gateway');
      if (key === 'codexTransport') return 'stdio';
    }
    return base[key];
  } });
}

export function scopeError(code, message, status = 409) { return failure(code, message, status); }
