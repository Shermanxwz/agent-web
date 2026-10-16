import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { pipeline } from 'node:stream/promises';

const HOP_HEADERS = new Set(['connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization', 'te', 'trailer', 'transfer-encoding', 'upgrade']);
const SUBMISSION_TTL_MS = 10 * 60 * 1000;
const UNCERTAIN_SUBMISSION_ERRORS = new Set(['COLLECTION_REMOTE_UNAVAILABLE', 'COLLECTION_REMOTE_INVALID_REPLY', 'CODEX_RPC_TIMEOUT', 'CODEX_APP_SERVER_EXITED', 'CODEX_WEBSOCKET_DISCONNECTED']);
function failure(code, message, status = 503) { return Object.assign(new Error(message), { code, status }); }
function inside(root, candidate) { const relative = path.relative(root, candidate); return !relative || (!relative.startsWith('..' + path.sep) && relative !== '..' && !path.isAbsolute(relative)); }

// The remote backend is this same gateway, not a second implementation of the
// Codex protocol. Its native CollectionHost owns isolation, leases and data.
// Only authenticated collection routes cross this private HTTP connection.
export class RemoteCollections {
  constructor({ url, tokenFile, origin, localMount = '', remoteRoot = '', control, maxPending = 64 }) {
    this.url = new URL(url);
    if (this.url.username || this.url.password || this.url.search || this.url.hash || this.url.pathname !== '/') throw failure('COLLECTION_REMOTE_CONFIG_INVALID', 'Remote collection URL must be an origin without credentials, path or query.');
    if (!['http:', 'https:'].includes(this.url.protocol) || (this.url.protocol === 'http:' && !['127.0.0.1', 'localhost', '[::1]'].includes(this.url.hostname))) throw failure('COLLECTION_REMOTE_CONFIG_INVALID', 'Remote collections require HTTPS or an HTTP loopback SSH tunnel.');
    this.tokenFile = tokenFile;
    this.origin = origin || this.url.origin;
    this.localMount = localMount ? path.resolve(localMount) : '';
    this.remoteRoot = remoteRoot ? path.resolve(remoteRoot) : '';
    if (Boolean(this.localMount) !== Boolean(this.remoteRoot)) throw failure('COLLECTION_REMOTE_CONFIG_INVALID', 'Remote root and local mount alias must be configured together.');
    this.control = control;
    this.maxPending = maxPending;
    // A tunnel hides peer latency from the local TCP stack. Reusing a socket
    // after the remote gateway's short keep-alive window can race its FIN and
    // reset a new request. Use fresh HTTP sockets over the persistent SSH
    // connection; an active SSE stream is still kept open until disconnected.
    this.agent = this.url.protocol === 'https:' ? new https.Agent({ keepAlive: false, maxSockets: maxPending }) : new http.Agent({ keepAlive: false, maxSockets: maxPending });
    // Inventory/auth/control traffic must not share undici's reusable socket
    // pool (or queue behind long-lived SSE and large history/file responses).
    this.controlAgent = this.url.protocol === 'https:' ? new https.Agent({ keepAlive: false, maxSockets: 8 }) : new http.Agent({ keepAlive: false, maxSockets: 8 });
    this.cookie = '';
    this.login = null;
    this.policy = '';
    this.policyTask = null;
    this.pending = new Set();
    this.submissions = new Map();
    this.submitting = 0;
    this.closed = false;
    this.store = { assertPathOutsideCollections: candidate => this.assertPathOutsideCollections(candidate) };
  }

  async init() {
    if (!this.tokenFile) throw failure('COLLECTION_REMOTE_CONFIG_INVALID', 'Remote collection token file is required.');
    const stat = fs.lstatSync(this.tokenFile);
    if (!stat.isFile() || stat.isSymbolicLink() || (process.platform !== 'win32' && (stat.mode & 0o077))) throw failure('COLLECTION_REMOTE_CONFIG_INVALID', 'Remote collection token must be a private regular file.');
    this.token = fs.readFileSync(this.tokenFile, 'utf8').trim();
    if (this.token.length < 32) throw failure('COLLECTION_REMOTE_CONFIG_INVALID', 'Remote collection token is too short.');
    // An unavailable development host must not prevent ordinary Web startup.
  }

  async ensureSession() {
    if (this.closed) throw failure('COLLECTION_REMOTE_CLOSED', 'Remote collection connection is closed.');
    if (this.cookie) return;
    if (!this.login) {
      const task = (async () => {
        let response;
        try {
          response = await this.controlRequest('/api/login', { method: 'POST', body: { token: this.token }, timeoutMs: 10_000 });
        } catch { throw failure('COLLECTION_REMOTE_UNAVAILABLE', '开发机集合后端暂时无法连接，请稍后重试。'); }
        if (response.status < 200 || response.status >= 300) throw failure('COLLECTION_REMOTE_AUTH_FAILED', '开发机集合后端认证失败。');
        const cookie = response.headers['set-cookie']?.[0]?.split(';', 1)[0];
        if (!cookie?.startsWith('cweb_session=')) throw failure('COLLECTION_REMOTE_AUTH_FAILED', '开发机集合后端未返回有效会话。');
        this.cookie = cookie;
        this.policy = '';
      })();
      this.login = task;
      task.finally(() => { if (this.login === task) this.login = null; }).catch(() => {});
    }
    await this.login;
  }

  controlRequest(pathname, { method = 'GET', body, timeoutMs = 15_000, cookie = '' } = {}) {
    if (this.closed) return Promise.reject(failure('COLLECTION_REMOTE_CLOSED', 'Remote collection connection is closed.'));
    const bytes = body === undefined ? null : Buffer.from(JSON.stringify(body));
    const transport = this.url.protocol === 'https:' ? https : http;
    return new Promise((resolve, reject) => {
      const request = transport.request(new URL(pathname, this.url), { method, agent: this.controlAgent,
        headers: { origin: this.origin, ...(cookie ? { cookie } : {}), ...(bytes ? { 'content-type': 'application/json', 'content-length': bytes.length } : {}) } });
      // A total deadline also covers a queued connection and a stalled body.
      const timer = setTimeout(() => request.destroy(new Error('Remote read deadline exceeded')), timeoutMs);
      request.once('error', reject);
      request.once('close', () => clearTimeout(timer));
      request.once('response', response => {
        const chunks = [];
        response.on('data', chunk => chunks.push(chunk));
        response.once('error', reject);
        response.once('end', () => resolve({ status: response.statusCode, headers: response.headers, text: Buffer.concat(chunks).toString('utf8') }));
      });
      request.end(bytes);
    });
  }

  async requestBackend(pathname, { method = 'GET', body, timeoutMs = 15_000, refreshAuth = true, retryTransport = true } = {}) {
    await this.ensureSession();
    let response;
    const requestCookie = this.cookie, started = performance.now();
    try {
      response = await this.controlRequest(pathname, { method, body, timeoutMs, cookie: requestCookie });
    } catch {
      const remaining = timeoutMs - (performance.now() - started);
      // A reconnect/reset can retire a socket between requests. One read-only
      // retry uses the remaining deadline; uncertain writes are never replayed.
      if (retryTransport && !this.closed && ['GET', 'HEAD'].includes(method) && remaining > 1) return this.requestBackend(pathname, { method, body, timeoutMs: remaining, refreshAuth, retryTransport: false });
      throw failure('COLLECTION_REMOTE_UNAVAILABLE', '开发机集合后端暂时无法连接，请稍后重试。');
    }
    if (response.status === 401) {
      if (this.cookie === requestCookie) { this.cookie = ''; this.policy = ''; }
      // A stale private relay session is not an offline development host.
      // Retry authentication once for reads only; never replay a write.
      if (refreshAuth && (method === 'GET' || method === 'HEAD')) {
        return this.requestBackend(pathname, { method, body, timeoutMs, refreshAuth: false, retryTransport });
      }
    }
    let value;
    try { value = JSON.parse(response.text); } catch { throw failure('COLLECTION_REMOTE_INVALID_REPLY', '开发机集合后端返回了无效响应，请重试同步。'); }
    if (response.status < 200 || response.status >= 300) throw Object.assign(failure(value.error || 'COLLECTION_REMOTE_ERROR', value.message || '开发机集合后端请求失败。', response.status === 401 ? 503 : response.status), { backendReply: value });
    return value;
  }

  // Reserve remote writes at the public entry point as well. Older isolated
  // gateways need not be restarted during an active turn to gain this guard.
  // Only bounded JSON acknowledgments are buffered; SSE/files still stream.
  async submit(url, envelope) {
    const id = envelope.clientRequestId || envelope.params?.clientUserMessageId;
    const thread = envelope.params?.threadId;
    if (!['turn/start', 'turn/steer', 'review/start', 'thread/fork', 'thread/revert'].includes(envelope.method) || !id || !thread) throw failure('INVALID_CLIENT_REQUEST_ID', 'A scoped submission requires a request ID and thread.', 400);
    if (this.closed) throw failure('COLLECTION_REMOTE_CLOSED', 'Remote collection connection is closed.');
    const now = Date.now();
    for (const [key, entry] of this.submissions) if (entry.expiresAt <= now) this.submissions.delete(key);
    const key = JSON.stringify([url.searchParams.get('collection'), envelope.method, thread, id]);
    const fingerprint = createHash('sha256').update(JSON.stringify(['review/start', 'thread/fork', 'thread/revert'].includes(envelope.method) ? envelope.params : [envelope.params.input, envelope.params.expectedTurnId || ''])).digest('hex');
    const existing = this.submissions.get(key);
    if (existing) {
      if (existing.fingerprint !== fingerprint) throw failure('SUBMISSION_ID_CONFLICT', 'The message ID was already used for different input', 409);
      return existing.promise;
    }
    if (this.pending.size + this.submitting >= this.maxPending) throw failure('COLLECTION_REMOTE_BUSY', '开发机集合连接繁忙，请稍后重试。');
    this.submitting++;
    const entry = { expiresAt: now + SUBMISSION_TTL_MS, fingerprint, promise: null };
    entry.promise = Promise.resolve().then(async () => {
      await this.syncControl();
      return this.requestBackend(url.pathname + url.search, { method: 'POST', body: envelope, timeoutMs: 150_000 });
    }).catch(error => {
      if (!UNCERTAIN_SUBMISSION_ERRORS.has(error.code) && this.submissions.get(key) === entry) this.submissions.delete(key);
      throw error;
    }).finally(() => { this.submitting--; });
    this.submissions.set(key, entry);
    while (this.submissions.size > 1024) this.submissions.delete(this.submissions.keys().next().value);
    return entry.promise;
  }

  async syncControl() {
    await this.ensureSession();
    const value = this.control?.() || { webWriteEnabled: true, autonomousMode: false };
    const key = JSON.stringify({ webWriteEnabled: Boolean(value.webWriteEnabled), autonomousMode: Boolean(value.autonomousMode) });
    if (this.policy === key) return;
    if (this.policyTask) { await this.policyTask; return this.syncControl(); }
    const task = this.requestBackend('/api/control', { method: 'POST', body: JSON.parse(key) }).then(() => { this.policy = key; });
    this.policyTask = task;
    try { await task; } finally { if (this.policyTask === task) this.policyTask = null; }
  }

  async assertPathOutsideCollections(candidate) {
    // Local ordinary conversations do not depend on remote availability unless
    // their requested root overlaps the mounted development storage.
    if (!this.localMount) return;
    const resolved = path.resolve(candidate);
    if (inside(resolved, this.localMount)) throw failure('CONVERSATION_COLLECTION_OVERLAP', '普通会话根目录不能包含远端集合挂载目录。', 409);
    if (!inside(this.localMount, resolved)) return;
    const mapped = path.join(this.remoteRoot, path.relative(this.localMount, resolved));
    const inventory = await this.requestBackend('/api/collections');
    for (const collection of inventory.collections || []) {
      if (inside(collection.path, mapped) || inside(mapped, collection.path)) throw failure('CONVERSATION_COLLECTION_OVERLAP', '普通会话目录不能位于项目集合内或包含项目集合。', 409);
    }
  }

  async forward(req, res, url, body = null) {
    if (this.pending.size >= this.maxPending) throw failure('COLLECTION_REMOTE_BUSY', '开发机集合连接繁忙，请稍后重试。');
    await this.syncControl();
    if (this.closed) throw failure('COLLECTION_REMOTE_CLOSED', 'Remote collection connection is closed.');
    if (this.pending.size >= this.maxPending) throw failure('COLLECTION_REMOTE_BUSY', '开发机集合连接繁忙，请稍后重试。');
    const headers = {};
    const connectionHeaders = String(req.headers.connection || '').toLowerCase().split(',').map(x => x.trim());
    for (const [key, value] of Object.entries(req.headers)) {
      if (!HOP_HEADERS.has(key) && !connectionHeaders.includes(key) && !['host', 'cookie', 'authorization', 'proxy-authorization', 'x-cweb-token'].includes(key)) headers[key] = value;
    }
    headers.cookie = this.cookie;
    headers.host = this.url.host;
    headers.origin = this.origin;
    if (body !== null) headers['content-length'] = Buffer.byteLength(body);
    const target = new URL(url.pathname + url.search, this.url);
    const transport = this.url.protocol === 'https:' ? https : http;
    await new Promise((resolve, reject) => {
      let done = false;
      let headerTimer;
      const upstream = transport.request(target, { method: req.method, headers, agent: this.agent });
      this.pending.add(upstream);
      const disconnect = () => { if (!res.writableEnded) upstream.destroy(); };
      const finish = error => {
        if (done) return;
        done = true;
        clearTimeout(headerTimer);
        this.pending.delete(upstream);
        req.off('aborted', disconnect);
        res.off('close', disconnect);
        if (error && !res.headersSent && !res.destroyed) reject(error); else { if (error && !res.destroyed) res.destroy(); resolve(); }
      };
      req.once('aborted', disconnect);
      res.once('close', disconnect);
      upstream.once('error', error => {
        if (!res.destroyed) console.warn(`[collection-relay] ${req.method} ${url.pathname} ${error.code || 'transport-error'} reused=${Boolean(upstream.reusedSocket)}`);
        finish(failure('COLLECTION_REMOTE_UNAVAILABLE', '开发机集合连接中断；请求结果可能不确定，请检查会话后重试。'));
      });
      upstream.once('close', () => { if (res.destroyed) finish(); });
      headerTimer = setTimeout(() => upstream.destroy(), url.pathname === '/api/meta' ? 150_000 : 45_000);
      upstream.once('response', response => {
        clearTimeout(headerTimer);
        if (response.statusCode === 401) {
          this.cookie = ''; this.policy = '';
          response.resume();
          finish(failure('COLLECTION_REMOTE_AUTH_FAILED', '开发机集合认证会话已过期，请重试同步。'));
          return;
        }
        const responseHeaders = {};
        for (const [key, value] of Object.entries(response.headers)) if (!HOP_HEADERS.has(key) && key !== 'set-cookie') responseHeaders[key] = value;
        res.writeHead(response.statusCode, responseHeaders);
        // No buffering, rewriting, or replay: SSE and attachment streams keep
        // native backpressure, and an uncertain write is never sent twice.
        void pipeline(response, res).then(() => finish(), finish);
      });
      if (body !== null) upstream.end(body);
      else void pipeline(req, upstream).catch(error => { upstream.destroy(error); });
    });
  }

  async close() {
    this.closed = true;
    for (const request of this.pending) request.destroy();
    this.agent.destroy();
    this.controlAgent.destroy();
    // The independently supervised remote gateway keeps accepted turns alive.
  }
}
