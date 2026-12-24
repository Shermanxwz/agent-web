import fs from 'node:fs';

export const READ_SCOPE = 'google_ultra_monitor_read';
export const POWER_SCOPE = 'google_ultra_monitor_power';
const ROUTES = new Map([
  ['/colab-monitor/status', { method: 'GET', scope: READ_SCOPE }],
  ['/gcloud-monitor/status', { method: 'GET', scope: READ_SCOPE }],
  ['/colab-monitor/power', { method: 'POST', scope: POWER_SCOPE }],
]);

const failure = (msg, status = 503) => Object.assign(new Error(msg), { status });

function validateUrl(raw, { root = false } = {}) {
  const url = new URL(raw);
  const lo = ['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname);
  if (url.username || url.password || url.hash || url.search || !(url.protocol === 'https:' || (url.protocol === 'http:' && lo)) || (root && url.pathname !== '/')) {
    throw failure('Google monitor URL configuration is invalid');
  }
  return url;
}

function readSecret(filename) {
  let fd;
  try {
    fd = fs.openSync(filename, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size > 16384 || (process.platform !== 'win32' && (stat.mode & 0o077))) throw new Error('Unsafe secret');
    const secret = fs.readFileSync(fd, 'utf8').trim();
    if (!secret || /[\r\n]/.test(secret)) throw new Error('Invalid secret');
    return secret;
  } catch { throw failure('Google monitor credential file is unavailable or unsafe'); }
  finally { if (fd !== undefined) fs.closeSync(fd); }
}

const envVal = (env, k) => String(env[`CWEB_GOOGLE_MONITOR_${k}`] || env[`GOOGLE_MONITOR_${k}`] || '').trim();

export function createGoogleMonitor({ env = process.env, fetchImpl = (...a) => globalThis.fetch(...a), now = Date.now } = {}) {
  const names = ['BASE_URL', 'TOKEN_URL', 'CLIENT_ID', 'CLIENT_SECRET_FILE', 'RESOURCE'];
  const values = Object.fromEntries(names.map((n) => [n, envVal(env, n)]));
  const configured = names.every((n) => values[n]);
  const scopes = (envVal(env, 'SCOPE') || `${READ_SCOPE} ${POWER_SCOPE}`).split(/\s+/).filter(Boolean);
  let configError = null, base, tokenUrl;
  if (configured) {
    try {
      base = validateUrl(values.BASE_URL, { root: true });
      if (!['127.0.0.1', '[::1]', 'localhost'].includes(base.hostname)) throw new Error('local only');
      tokenUrl = validateUrl(values.TOKEN_URL);
      const resource = validateUrl(values.RESOURCE);
      if (resource.pathname !== '/google-ultra/monitor' || scopes.some((s) => ![READ_SCOPE, POWER_SCOPE].includes(s)) || !scopes.includes(READ_SCOPE)) {
        throw new Error('invalid grant');
      }
    } catch { configError = failure('Google monitor OAuth configuration is invalid'); }
  }
  let cached = null, pending = null, lastFailure = null;
  const ensure = () => { if (!configured) throw failure('Google monitor authentication is not configured'); if (configError) throw configError; };

  async function getToken() {
    ensure();
    if (cached && now() < cached.refreshAt) return cached.token;
    if (pending) return pending;
    pending = Promise.resolve().then(async () => {
      try {
        const body = new URLSearchParams({ grant_type: 'client_credentials', client_id: values.CLIENT_ID, client_secret: readSecret(values.CLIENT_SECRET_FILE), resource: values.RESOURCE, scope: scopes.join(' ') });
        const r = await fetchImpl(tokenUrl.href, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body, redirect: 'error', signal: AbortSignal.timeout(10_000) });
        if (!r.ok) { try { await r.body?.cancel(); } catch {} throw new Error('rejected'); }
        const d = await r.json(), ttlSec = Number(d.expires_in), granted = typeof d.scope === 'string' ? d.scope.trim().split(/\s+/) : [];
        if (typeof d.access_token !== 'string' || !d.access_token || d.access_token.length > 16384 || /\s/.test(d.access_token) || String(d.token_type).toLowerCase() !== 'bearer' || !Number.isFinite(ttlSec) || ttlSec <= 0 || ttlSec > 86400 || scopes.some((s) => !granted.includes(s)) || granted.some((s) => !scopes.includes(s))) {
          throw new Error('invalid token');
        }
        const ttl = ttlSec * 1000;
        cached = { token: d.access_token, refreshAt: now() + ttl - Math.min(30_000, ttl / 2) };
        lastFailure = null;
        return cached.token;
      } catch (e) {
        cached = null; lastFailure = 'Google monitor authentication unavailable';
        if (e.status && String(e.message || '').startsWith('Google monitor credential')) throw e;
        throw failure(lastFailure);
      }
    }).finally(() => { pending = null; });
    return pending;
  }

  async function request(route, opts = {}) {
    ensure();
    const policy = ROUTES.get(route);
    if (!policy || (opts.method || 'GET') !== policy.method || !scopes.includes(policy.scope)) throw failure('Google monitor operation is not permitted', 403);
    const timeoutMs = Number(opts.timeoutMs) > 0 ? Number(opts.timeoutMs) : (policy.method === 'POST' ? 25_000 : 12_000);
    const send = async (tok) => {
      try {
        const target = new URL(route, base);
        if (route === '/colab-monitor/status' && opts.readinessOnly) target.searchParams.set('readiness', '1');
        return await fetchImpl(target.href, { method: policy.method, headers: { Authorization: `Bearer ${tok}`, ...(policy.method === 'POST' ? { 'Content-Type': 'application/json' } : {}) }, ...(policy.method === 'POST' ? { body: opts.body } : {}), redirect: 'error', signal: AbortSignal.timeout(timeoutMs) });
      } catch { lastFailure = 'Google monitor service unavailable'; throw failure(lastFailure, 502); }
    };
    const tok = await getToken();
    let r = await send(tok);
    if (r.status === 401) {
      if (cached?.token === tok) cached = null;
      if (policy.method === 'GET') { try { await r.body?.cancel(); } catch {} r = await send(await getToken()); }
    }
    if (!r.ok) {
      lastFailure = r.status === 401 || r.status === 403 ? 'Google monitor authorization rejected' : 'Google monitor service unavailable';
      try { await r.body?.cancel(); } catch {}
      throw failure(lastFailure, 502);
    }
    lastFailure = null;
    return r;
  }

  return { request, status: () => ({ configured: configured && !configError, powerAvailable: configured && !configError && Boolean(cached) && scopes.includes(POWER_SCOPE) && !lastFailure, error: !configured ? 'Google monitor authentication is not configured' : (configError?.message || lastFailure) }) };
}
