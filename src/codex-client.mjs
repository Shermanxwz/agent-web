import { EventEmitter } from 'node:events';
import { spawn } from 'node:child_process';
import { closeSync, constants as fsConstants, createWriteStream, fstatSync, ftruncateSync, lstatSync, openSync } from 'node:fs';
import path from 'node:path';

export class CodexRpcError extends Error {
  constructor(message, rpc) {
    super(message);
    this.name = 'CodexRpcError';
    this.rpc = rpc;
  }
}

export class CodexClientBusyError extends Error {
  constructor(message = 'Codex App Server client is busy') {
    super(message);
    this.name = 'CodexClientBusyError';
    this.status = 503;
    this.code = 'CODEX_CLIENT_BUSY';
  }
}

export function sanitizedCodexEnv(source = process.env) {
  return Object.fromEntries(Object.entries(source).filter(([key]) => !key.startsWith('CWEB_')));
}

function assertNoSymlinkedPath(pathname) {
  const absolute = path.resolve(pathname);
  const parsed = path.parse(absolute);
  let current = parsed.root;
  for (const segment of absolute.slice(parsed.root.length).split(path.sep).filter(Boolean)) {
    current = path.join(current, segment);
    try {
      if (lstatSync(current).isSymbolicLink()) throw new Error(`diagnostic path contains a symbolic link: ${current}`);
    } catch (error) {
      if (error?.code === 'ENOENT') break;
      throw error;
    }
  }
}

export class CodexAppServer extends EventEmitter {
  constructor({
    codexBin = 'codex', cwd, transport = 'stdio', serverUrl = 'ws://127.0.0.1:43999',
    experimental = false, capabilities = {}, timeoutMs = 600_000, initializeTimeoutMs = 30_000,
    maxPending = 64, maxServerRequests = maxPending, maxStdinBufferBytes = 96 * 1024 * 1024,
    maxLineBytes = 32 * 1024 * 1024, env = null, launch = null, stderrPath = '', stderrMaxBytes = 2 * 1024 * 1024,
    closeGraceMs = 4_000, webSocketFactory = null, fullHistoryReader = null,
  }) {
    super();
    this.codexBin = codexBin;
    this.cwd = cwd;
    this.transport = transport === 'websocket' ? 'websocket' : 'stdio';
    this.serverUrl = serverUrl;
    this.webSocketFactory = webSocketFactory;
    this.fullHistoryReader = fullHistoryReader;
    this.experimental = experimental;
    this.capabilities = capabilities && typeof capabilities === 'object' ? capabilities : {};
    this.timeoutMs = timeoutMs;
    this.initializeTimeoutMs = Number.isFinite(initializeTimeoutMs) && initializeTimeoutMs > 0
      ? initializeTimeoutMs : 30_000;
    this.maxPending = maxPending;
    this.maxServerRequests = maxServerRequests;
    this.maxStdinBufferBytes = maxStdinBufferBytes;
    this.maxLineBytes = maxLineBytes;
    // `launch` is an optional process specification used by isolated
    // runtimes (for example bubblewrap).  The default remains the historic
    // direct `codex app-server --listen stdio://` launch.
    this.environment = env && typeof env === 'object' ? sanitizedCodexEnv(env) : null;
    this.launch = launch;
    this.stderrPath = typeof stderrPath === 'string' ? stderrPath : '';
    this.stderrMaxBytes = Number.isFinite(stderrMaxBytes) && stderrMaxBytes > 0 ? Math.floor(stderrMaxBytes) : 2 * 1024 * 1024;
    this.closeGraceMs = Number.isFinite(closeGraceMs) && closeGraceMs >= 0 ? Math.floor(closeGraceMs) : 4_000;
    this.stderrBytes = 0;
    this.stderrStream = null;
    this.stderrClosePromise = Promise.resolve();
    this.closePromise = null;
    this.nextId = 1;
    this.pending = new Map();
    this.serverRequests = new Map();
    this.child = null;
    this.socket = null;
    this.ready = null;
    this.closed = false;
    this.initializeResult = null;
    this.generation = 0;
    this.protocolTerminationGeneration = null;
    this.stdoutBuffer = Buffer.alloc(0);
  }

  start() {
    if (this.closed) return Promise.reject(new Error('Codex App Server client is closed'));
    if (this.ready) return this.ready;
    const promise = this.#startTransport();
    this.ready = promise;
    promise.catch(() => { if (this.ready === promise) this.ready = null; });
    return promise;
  }

  #startTransport() {
    return this.transport === 'websocket' ? this.#startWebSocket() : this.#startProcess();
  }

  #initializeCapabilities() {
    const configuredExtensions = this.capabilities.extensions && typeof this.capabilities.extensions === 'object'
      ? this.capabilities.extensions : {};
    const extensions = Object.fromEntries(
      Object.entries({ 'openai/form': {}, ...configuredExtensions }).filter(([, value]) => value !== undefined),
    );
    const capabilities = {
      ...(this.experimental ? { experimentalApi: true } : {}),
      ...this.capabilities,
      extensions,
    };
    if (!Array.isArray(capabilities.optOutNotificationMethods) || !capabilities.optOutNotificationMethods.length) {
      delete capabilities.optOutNotificationMethods;
    }
    if (!capabilities.requestAttestation) delete capabilities.requestAttestation;
    if (!capabilities.experimentalApi) delete capabilities.experimentalApi;
    return capabilities;
  }

  async #startProcess() {
    const generation = ++this.generation;
    let child;
    if (!this.launch) {
      child = spawn(this.codexBin, ['app-server', '--listen', 'stdio://'], {
        cwd: this.cwd,
        stdio: ['pipe', 'pipe', 'pipe'],
        env: this.environment || sanitizedCodexEnv(),
      });
    } else {
      const launch = typeof this.launch === 'function'
        ? await this.launch({ codexBin: this.codexBin, cwd: this.cwd, env: this.environment || sanitizedCodexEnv() })
        : this.launch;
      const command = launch.command || launch.file || this.codexBin;
      const args = Array.isArray(launch.args) ? launch.args : ['app-server', '--listen', 'stdio://'];
      const spawnOptions = launch.spawnOptions && typeof launch.spawnOptions === 'object' ? { ...launch.spawnOptions } : {};
      delete spawnOptions.cwd;
      delete spawnOptions.env;
      delete spawnOptions.stdio;
      child = spawn(command, args, {
        ...spawnOptions,
        cwd: launch.cwd || this.cwd,
        stdio: ['pipe', 'pipe', 'pipe'],
        env: sanitizedCodexEnv(launch.env || this.environment || sanitizedCodexEnv()),
      });
    }
    this.child = child;
    this.stdoutBuffer = Buffer.alloc(0);
    if (this.stderrPath) {
      let fd = null;
      try {
        assertNoSymlinkedPath(this.stderrPath);
        fd = openSync(this.stderrPath, fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_APPEND | fsConstants.O_NOFOLLOW, 0o600);
        const existing = fstatSync(fd);
        if (existing.size >= this.stderrMaxBytes) ftruncateSync(fd, 0);
        this.stderrStream = createWriteStream(null, { fd, autoClose: true });
        this.stderrClosePromise = new Promise((resolve) => this.stderrStream.once('close', resolve));
        this.stderrBytes = 0;
        this.stderrStream.on('error', () => { /* diagnostics must not break RPC transport */ });
      } catch {
        if (fd !== null) {
          try { closeSync(fd); } catch { /* diagnostics */ }
        }
        this.stderrStream = null;
      }
    }

    const failTransport = (error) => {
      if (this.child !== child || generation !== this.generation) return;
      this.#failAll(error);
      this.emit('transportError', { error, generation });
    };
    child.stdout.on('data', (chunk) => this.#onStdoutChunk(child, generation, chunk));
    child.stderr.on('data', (chunk) => {
      if (this.child !== child) return;
      if (this.stderrStream?.writable) {
        try {
          const bytes = Buffer.from(chunk);
          const remaining = this.stderrMaxBytes - this.stderrBytes;
          if (remaining > 0) {
            const bounded = bytes.length > remaining ? bytes.subarray(0, remaining) : bytes;
            this.stderrStream.write(bounded);
            this.stderrBytes += bounded.length;
          }
        } catch { /* closing diagnostics */ }
      }
      this.emit('stderr', chunk.toString());
    });
    child.stdin.on('error', failTransport);
    child.once('error', failTransport);
    child.once('exit', (code, signal) => this.#onExit(child, generation, code, signal));

    try {
      const result = await this.#requestRaw('initialize', {
        clientInfo: { name: 'codex_app_server_web', title: 'Codex App Server Web', version: '0.4.0' },
        capabilities: this.#initializeCapabilities(),
      }, this.initializeTimeoutMs);
      if (this.child !== child || generation !== this.generation) throw new Error('Codex App Server changed during initialization');
      this.#send({ method: 'initialized', params: {} });
      this.initializeResult = result;
      this.emit('ready', result);
      return result;
    } catch (error) {
      this.emit('startError', {
        error,
        generation,
        pid: child.pid,
        pendingMethods: [...this.pending.values()].map((pending) => pending.method),
      });
      if (this.child === child && !child.killed) child.kill('SIGTERM');
      throw error;
    }
  }

  async #startWebSocket() {
    const WebSocketImpl = globalThis.WebSocket;
    if (!this.webSocketFactory && typeof WebSocketImpl !== 'function') {
      const error = new Error('This Node.js runtime does not provide the WebSocket client required by CWEB_CODEX_TRANSPORT=websocket');
      error.code = 'WEBSOCKET_UNAVAILABLE';
      throw error;
    }
    const generation = ++this.generation;
    let socket;
    try { socket = this.webSocketFactory ? this.webSocketFactory(this.serverUrl) : new WebSocketImpl(this.serverUrl); }
    catch (error) {
      error.code ||= 'CODEX_WEBSOCKET_CONNECT_FAILED';
      throw error;
    }
    this.socket = socket;
    let opened = false;
    let ended = false;
    let resolveOpen;
    let rejectOpen;
    const opening = new Promise((resolve, reject) => { resolveOpen = resolve; rejectOpen = reject; });
    const transportError = (message, cause = null) => {
      if (this.socket !== socket || generation !== this.generation || ended) return;
      const error = new Error(message);
      error.code = 'CODEX_WEBSOCKET_DISCONNECTED';
      if (cause) error.cause = cause;
      if (!opened) rejectOpen(error);
      this.#onSocketExit(socket, generation, null, '', error);
      ended = true;
    };
    socket.addEventListener('open', () => {
      if (this.socket !== socket || generation !== this.generation || ended) return;
      opened = true;
      resolveOpen();
    });
    socket.addEventListener('error', (event) => {
      const detail = event?.message ? `: ${event.message}` : '';
      transportError(`Codex App Server WebSocket error${detail}`, event);
    });
    socket.addEventListener('close', (event) => {
      if (this.socket !== socket || generation !== this.generation || ended) return;
      const detail = event?.reason ? `: ${event.reason}` : '';
      const error = new Error(`Codex App Server WebSocket closed (${event?.code ?? 'unknown'})${detail}`);
      error.code = 'CODEX_WEBSOCKET_DISCONNECTED';
      if (!opened) rejectOpen(error);
      this.#onSocketExit(socket, generation, event?.code ?? null, event?.reason || '', error);
      ended = true;
    });
    socket.addEventListener('message', (event) => {
      void this.#onWebSocketMessage(socket, generation, event?.data).catch((error) => {
        transportError(`Codex App Server WebSocket message could not be read: ${error.message}`, error);
      });
    });

    try {
      await opening;
      const result = await this.#requestRaw('initialize', {
        clientInfo: { name: 'codex_app_server_web', title: 'Codex App Server Web', version: '0.4.0' },
        capabilities: this.#initializeCapabilities(),
      }, this.initializeTimeoutMs);
      if (this.socket !== socket || generation !== this.generation || ended) throw new Error('Codex App Server WebSocket changed during initialization');
      this.#send({ method: 'initialized', params: {} });
      this.initializeResult = result;
      this.emit('ready', result);
      return result;
    } catch (error) {
      this.emit('startError', {
        error,
        generation,
        url: this.serverUrl,
        pendingMethods: [...this.pending.values()].map((pending) => pending.method),
      });
      if (this.socket === socket && !ended) {
        ended = true;
        try { socket.close(); } catch { /* ignore */ }
        this.#onSocketExit(socket, generation, null, '', error);
      }
      throw error;
    }
  }

  async #onWebSocketMessage(socket, generation, data) {
    if (this.socket !== socket || generation !== this.generation) return;
    let text;
    if (typeof data === 'string') text = data;
    else if (data instanceof ArrayBuffer) text = new TextDecoder().decode(data);
    else if (ArrayBuffer.isView(data)) text = new TextDecoder().decode(data);
    else if (data && typeof data.text === 'function') text = await data.text();
    else text = String(data ?? '');
    if (!text) return;
    if (Buffer.byteLength(text) > this.maxLineBytes) {
      if (this.protocolTerminationGeneration === generation) return;
      this.protocolTerminationGeneration = generation;
      const error = new Error(`Codex App Server emitted a WebSocket message larger than ${this.maxLineBytes} bytes`);
      error.code = 'CODEX_PROTOCOL_LINE_TOO_LARGE';
      this.emit('protocolError', { message: error.message, code: error.code });
      try { socket.close(1009, 'message too large'); } catch { /* handled by close/error */ }
      return;
    }
    // The official WebSocket transport sends one JSON object per message. The
    // split also accepts JSONL from compatible proxies without weakening the
    // same per-message protocol parser and limits.
    for (const line of text.split(/\r?\n/)) {
      if (line.trim()) this.#onLine(line.trim());
    }
  }

  #onStdoutChunk(child, generation, chunk) {
    if (this.child !== child || generation !== this.generation) return;
    this.stdoutBuffer = Buffer.concat([this.stdoutBuffer, Buffer.from(chunk)]);
    if (this.stdoutBuffer.length > this.maxLineBytes && this.stdoutBuffer.indexOf(0x0a) === -1) {
      const error = new Error(`Codex App Server emitted a JSONL line larger than ${this.maxLineBytes} bytes`);
      error.code = 'CODEX_PROTOCOL_LINE_TOO_LARGE';
      this.#terminateForProtocolError(child, generation, error);
      return;
    }
    for (;;) {
      const newline = this.stdoutBuffer.indexOf(0x0a);
      if (newline < 0) break;
      const line = this.stdoutBuffer.subarray(0, newline);
      this.stdoutBuffer = this.stdoutBuffer.subarray(newline + 1);
      if (!line.length) continue;
      if (line.length > this.maxLineBytes) {
        const error = new Error(`Codex App Server emitted a JSONL line larger than ${this.maxLineBytes} bytes`);
        error.code = 'CODEX_PROTOCOL_LINE_TOO_LARGE';
        this.#terminateForProtocolError(child, generation, error);
        return;
      }
      this.#onLine(line.toString('utf8'));
    }
  }

  #terminateForProtocolError(child, generation, error) {
    if (this.child !== child || generation !== this.generation || this.protocolTerminationGeneration === generation) return;
    this.protocolTerminationGeneration = generation;
    this.emit('protocolError', { message: error.message, code: error.code });
    child.kill('SIGTERM');
  }

  #send(message) {
    if (this.transport === 'websocket') {
      const socket = this.socket;
      if (!socket || socket.readyState !== 1) throw new Error('Codex App Server WebSocket is unavailable');
      const data = JSON.stringify(message);
      const bytes = Buffer.byteLength(data);
      if ((socket.bufferedAmount || 0) + bytes > this.maxStdinBufferBytes) {
        throw new CodexClientBusyError('Codex App Server WebSocket backpressure limit reached');
      }
      try { socket.send(data); }
      catch (error) {
        if (this.socket === socket) this.#failAll(error);
        throw error;
      }
      return;
    }
    const child = this.child;
    if (!child?.stdin?.writable) throw new Error('Codex App Server stdin is unavailable');
    const data = `${JSON.stringify(message)}\n`;
    const bytes = Buffer.byteLength(data);
    if (child.stdin.writableLength + bytes > this.maxStdinBufferBytes) {
      throw new CodexClientBusyError('Codex App Server stdin backpressure limit reached');
    }
    try { child.stdin.write(data); }
    catch (error) {
      if (this.child === child) this.#failAll(error);
      throw error;
    }
  }

  #removePendingSignal(pending) {
    if (pending?.signal && pending.onAbort) pending.signal.removeEventListener('abort', pending.onAbort);
  }

  #onLine(line) {
    let message;
    try { message = JSON.parse(line); }
    catch {
      this.emit('protocolError', { message: 'Malformed JSON from Codex App Server', line: line.slice(0, 4000) });
      return;
    }
    if (message.id !== undefined && message.method === undefined) {
      const key = String(message.id);
      const pending = this.pending.get(key);
      if (!pending) return;
      this.pending.delete(key);
      clearTimeout(pending.timer);
      this.#removePendingSignal(pending);
      if (message.error) pending.reject(new CodexRpcError(message.error.message || 'Codex RPC error', message.error));
      else pending.resolve(message.result);
      return;
    }
    if (message.id !== undefined && message.method) {
      const key = String(message.id);
      if (!this.serverRequests.has(key) && this.serverRequests.size >= this.maxServerRequests) {
        try { this.#send({ id: message.id, error: { code: -32001, message: 'Web client server-request capacity reached; retry later.' } }); } catch { /* handled by child lifecycle */ }
        this.emit('protocolError', { message: 'Codex server-request capacity reached', method: message.method });
        return;
      }
      this.serverRequests.set(key, message);
      this.emit('serverRequest', message);
      this.emit('message', message);
      return;
    }
    if (message.method) {
      if (message.method === 'serverRequest/resolved') {
        const id = message.params?.requestId ?? message.params?.id;
        if (id != null) this.serverRequests.delete(String(id));
      }
      this.emit('notification', message);
      this.emit('message', message);
    }
  }

  #requestRaw(method, params = {}, timeoutMs = this.timeoutMs, signal = null) {
    if (this.pending.size >= this.maxPending) return Promise.reject(new CodexClientBusyError());
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const rejectAborted = () => {
        const pending = this.pending.get(String(id));
        if (!pending) return;
        clearTimeout(pending.timer);
        this.pending.delete(String(id));
        this.#removePendingSignal(pending);
        const error = new Error(`Codex request aborted: ${method}`);
        error.code = 'CODEX_RPC_ABORTED';
        error.status = 499;
        reject(error);
      };
      const timer = setTimeout(() => {
        const pending = this.pending.get(String(id));
        if (!pending) return;
        this.pending.delete(String(id));
        this.#removePendingSignal(pending);
        const error = new Error(`Codex request timed out: ${method}`);
        error.code = 'CODEX_RPC_TIMEOUT';
        reject(error);
      }, timeoutMs);
      const pending = { resolve, reject, timer, method, signal, onAbort: rejectAborted };
      this.pending.set(String(id), pending);
      if (signal) {
        if (signal.aborted) { rejectAborted(); return; }
        signal.addEventListener('abort', rejectAborted, { once: true });
      }
      try { this.#send({ id, method, params }); }
      catch (error) {
        clearTimeout(timer);
        this.pending.delete(String(id));
        this.#removePendingSignal(pending);
        reject(error);
      }
    });
  }

  async request(method, params = {}, timeoutMs = this.timeoutMs, signal = null) {
    await this.start();
    if (signal?.aborted) {
      const error = new Error(`Codex request aborted: ${method}`);
      error.code = 'CODEX_RPC_ABORTED';
      error.status = 499;
      throw error;
    }
    if (this.threadPolicy && ['thread/resume', 'thread/unsubscribe', 'turn/start'].includes(method)) {
      return this.threadPolicy.dispatch(method, params, signal, input => this.#requestRaw(method, input, timeoutMs, signal));
    }
    // Older browser clients, subagent inspectors and compatibility fallbacks
    // can still request unpaged output directly. An oversized read must never
    // disconnect the writer, even when the caller bypasses item paging.
    const bulk = this.transport === 'websocket' && this.fullHistoryReader
      && ((method === 'thread/read' && params.includeTurns === true)
        || (method === 'thread/turns/list' && params.itemsView === 'full'));
    const result = bulk
      ? await this.fullHistoryReader.read({
        direct: method, serverUrl: this.serverUrl, experimental: this.experimental,
        params, timeoutMs, maxLineBytes: this.maxLineBytes, signal,
      })
      : await this.#requestRaw(method, params, timeoutMs, signal);
    if (method === 'thread/read' || method === 'thread/loaded/list') this.threadPolicy?.observeRead(method, params, result);
    return result;
  }

  async notify(method, params = {}) {
    await this.start();
    this.#send({ method, params });
  }

  respond(id, result) {
    const key = String(id);
    if (!this.serverRequests.has(key)) throw Object.assign(new Error('Server request is no longer pending'), { status: 404, code: 'SERVER_REQUEST_NOT_PENDING' });
    this.#send({ id, result });
    this.serverRequests.delete(key);
  }

  respondError(id, error) {
    const key = String(id);
    if (!this.serverRequests.has(key)) throw Object.assign(new Error('Server request is no longer pending'), { status: 404, code: 'SERVER_REQUEST_NOT_PENDING' });
    this.#send({ id, error });
    this.serverRequests.delete(key);
  }

  pendingServerRequests() { return [...this.serverRequests.values()]; }
  isReady() {
    const transportReady = this.transport === 'websocket'
      ? this.socket?.readyState === 1
      : this.child?.stdin?.writable;
    return Boolean(transportReady && this.initializeResult && this.ready);
  }

  #clearServerRequests(reason) {
    if (!this.serverRequests.size) return;
    const ids = [...this.serverRequests.keys()];
    this.serverRequests.clear();
    this.emit('serverRequestsCleared', { ids, reason: reason?.message || String(reason || 'connection closed') });
  }

  #failAll(error) {
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      this.#removePendingSignal(pending);
      pending.reject(error);
    }
    this.pending.clear();
  }

  #onExit(child, generation, code, signal) {
    if (this.child !== child || generation !== this.generation) return;
    const error = new Error(`Codex App Server exited (${code ?? signal ?? 'unknown'})`);
    error.code = 'CODEX_APP_SERVER_EXITED';
    const pendingMethods = [...this.pending.values()].map((pending) => pending.method);
    const exit = {
      code,
      signal,
      generation,
      pid: child.pid,
      killed: child.killed,
      exitCode: child.exitCode,
      signalCode: child.signalCode,
      pendingMethods,
    };
    this.child = null;
    this.#closeStderr();
    this.ready = null;
    this.initializeResult = null;
    this.stdoutBuffer = Buffer.alloc(0);
    this.#failAll(error);
    this.#clearServerRequests(error);
    this.emit('exit', exit);
    if (!this.closed) this.emit('crash', error);
  }

  #onSocketExit(socket, generation, closeCode, closeReason, suppliedError = null) {
    if (this.socket !== socket || generation !== this.generation) return;
    const error = suppliedError || new Error(`Codex App Server WebSocket closed (${closeCode ?? 'unknown'})`);
    error.code ||= 'CODEX_WEBSOCKET_DISCONNECTED';
    this.socket = null;
    this.ready = null;
    this.initializeResult = null;
    const pendingMethods = [...this.pending.values()].map((pending) => pending.method);
    this.#failAll(error);
    this.#clearServerRequests(error);
    this.emit('exit', {
      code: null,
      signal: null,
      generation,
      pid: null,
      killed: false,
      exitCode: null,
      signalCode: null,
      closeCode,
      closeReason,
      transport: 'websocket',
      pendingMethods,
    });
    if (!this.closed) this.emit('crash', error);
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    this.ready = null;
    this.initializeResult = null;
    this.#failAll(new Error('Codex App Server client closed'));
    this.#clearServerRequests(new Error('Codex App Server client closed'));
    const socket = this.socket;
    this.socket = null;
    if (socket && (socket.readyState === 0 || socket.readyState === 1)) {
      try { socket.close(1000, 'gateway shutdown'); } catch { /* ignore */ }
    }
    const child = this.child;
    if (!child || child.exitCode !== null) {
      this.closePromise = this.#closeStderr();
      return;
    }
    this.closePromise = new Promise((resolve) => {
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        clearTimeout(force);
        Promise.resolve(this.stderrClosePromise).then(resolve, resolve);
      };
      const force = setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null) {
          try { child.kill('SIGKILL'); } catch { /* process already gone */ }
        }
      }, this.closeGraceMs);
      force.unref();
      child.once('exit', finish);
      child.once('error', finish);
      try { child.kill('SIGTERM'); } catch { finish(); }
    });
  }

  async closeAsync() {
    if (!this.closed) this.close();
    await (this.closePromise || Promise.resolve());
  }

  #closeStderr() {
    const stream = this.stderrStream;
    this.stderrStream = null;
    if (!stream) return this.stderrClosePromise;
    try { stream.end(); } catch { /* diagnostics */ }
    return this.stderrClosePromise;
  }
}
