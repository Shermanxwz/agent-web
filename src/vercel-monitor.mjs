import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';

const VERCEL_GATEWAY_HOST = 'ai-gateway.vercel.sh';
const DEFAULT_FRESH_TTL_MS = 60_000;
const DEFAULT_STALE_AFTER_MS = 10 * 60_000;
const INVALID_RESPONSE = 'Vercel AI Gateway 返回的额度数据不完整';

function parseNonNegNumber(raw) {
  if (typeof raw === 'number') return Number.isFinite(raw) && raw >= 0 ? raw : null;
  if (typeof raw === 'string' && /^\d+(?:\.\d+)?$/.test(raw.trim())) {
    const n = Number(raw.trim());
    return Number.isFinite(n) && n >= 0 ? n : null;
  }
  return null;
}

function parseIsoMs(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  const ms = Date.parse(raw);
  return Number.isFinite(ms) && ms > 0 ? ms : null;
}

function clampPct(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(100, value));
}

export function findVercelProvider(providers) {
  if (!Array.isArray(providers)) return null;
  for (const p of providers) {
    if (!p || p.enabled === false) continue;
    const key = String(p.apiKey || '').trim();
    if (!key) continue;
    let url;
    try {
      url = new URL(String(p.baseUrl || '').trim());
    } catch {
      continue;
    }
    if (url.protocol !== 'https:' || url.hostname.toLowerCase() !== VERCEL_GATEWAY_HOST) continue;
    const base = url.toString().replace(/\/+$/, '');
    const creditsUrl = /\/v1$/i.test(base) ? `${base}/credits` : `${base}/v1/credits`;
    return {
      apiKey: key,
      creditsUrl,
      providerId: String(p.id || ''),
      name: String(p.name || 'Vercel').trim() || 'Vercel',
    };
  }
  return null;
}

export function parseVercelCredits(body) {
  if (!body || typeof body !== 'object') return null;
  const balance = parseNonNegNumber(body.balance);
  if (balance === null) return null;
  const totalUsed = parseNonNegNumber(body.total_used);

  let tokenPass = null;
  if (body.token_pass && typeof body.token_pass === 'object') {
    const granted = parseNonNegNumber(body.token_pass.granted);
    const remaining = parseNonNegNumber(body.token_pass.remaining);
    if (granted !== null && remaining !== null && granted > 0) {
      const used = Math.max(0, granted - remaining);
      const resetsAt = parseIsoMs(body.token_pass.resets_at);
      let window = null;
      const rawWin = body.token_pass.window;
      if (rawWin && typeof rawWin === 'object') {
        const limit = parseNonNegNumber(rawWin.limit);
        const winUsed = parseNonNegNumber(rawWin.used);
        if (limit !== null && winUsed !== null && limit > 0) {
          const startedAt = parseIsoMs(rawWin.started_at);
          const winResetsAt = parseIsoMs(rawWin.resets_at);
          const durationMins = startedAt && winResetsAt && winResetsAt > startedAt
            ? Math.round((winResetsAt - startedAt) / 60_000)
            : 300;
          window = {
            limit,
            used: winUsed,
            remaining: Math.max(0, limit - winUsed),
            usedPercent: clampPct((winUsed / limit) * 100),
            remainingPercent: clampPct(((limit - winUsed) / limit) * 100),
            startedAt,
            resetsAt: winResetsAt,
            durationMins,
          };
        }
      }
      tokenPass = {
        granted,
        remaining,
        used,
        usedPercent: clampPct((used / granted) * 100),
        remainingPercent: clampPct((remaining / granted) * 100),
        resetsAt,
        window,
      };
    }
  }

  return {
    balance,
    ...(totalUsed !== null ? { totalUsed } : {}),
    tokenPass,
  };
}

function httpError(status) {
  if (status === 401 || status === 403) return `Vercel 拒绝访问（HTTP ${status}）`;
  if (status === 429) return 'Vercel 查询过于频繁（HTTP 429）';
  return `Vercel 额度查询失败（HTTP ${status}）`;
}

export function createVercelMonitor({
  provider = null,
  canPersist = () => true,
  stateDir = '',
  fetchImpl = (...args) => globalThis.fetch(...args),
  now = () => Date.now(),
  freshTtlMs = DEFAULT_FRESH_TTL_MS,
  staleAfterMs = DEFAULT_STALE_AFTER_MS,
} = {}) {
  if (typeof provider === 'function') {
    let currentSig = '';
    let monitor = null;
    const signature = (p) => (p?.apiKey && p?.creditsUrl ? `${p.creditsUrl}\0${p.apiKey}` : '');
    const current = () => {
      const resolved = provider();
      const sig = signature(resolved);
      if (sig !== currentSig || !monitor) {
        currentSig = sig;
        monitor = createVercelMonitor({
          provider: resolved,
          stateDir,
          fetchImpl,
          now,
          freshTtlMs,
          staleAfterMs,
          canPersist: () => signature(provider()) === sig,
        });
      }
      return monitor;
    };
    return {
      get configured() { return current().configured; },
      read: () => current().read(),
      async refresh(options) {
        const active = current();
        const result = await active.refresh(options);
        return current() === active ? result : current().read();
      },
    };
  }

  const key = String(provider?.apiKey || '').trim();
  const creditsUrl = String(provider?.creditsUrl || '').trim();
  const label = String(provider?.name || 'Vercel').trim() || 'Vercel';
  if (!key || !creditsUrl) {
    return {
      configured: false,
      read: () => null,
      refresh: async () => null,
    };
  }

  const keyId = createHash('sha256').update(`${creditsUrl}\0${key}`).digest('hex');
  const cachePath = stateDir ? path.join(stateDir, 'vercel-credits.json') : '';
  let lastSuccess = null;
  let lastAttempt = null;
  let lastAttemptMs = 0;
  let error = '等待首次查询';
  let inFlight = null;

  if (cachePath) {
    try {
      const cached = JSON.parse(fs.readFileSync(cachePath, 'utf8'));
      const parsed = cached && typeof cached === 'object' ? {
        balance: cached.balance,
        total_used: cached.totalUsed,
        token_pass: cached.tokenPass
          ? {
              granted: cached.tokenPass.granted,
              remaining: cached.tokenPass.remaining,
              resets_at: cached.tokenPass.resetsAt ? new Date(cached.tokenPass.resetsAt).toISOString() : null,
              window: cached.tokenPass.window
                ? {
                    limit: cached.tokenPass.window.limit,
                    used: cached.tokenPass.window.used,
                    started_at: cached.tokenPass.window.startedAt ? new Date(cached.tokenPass.window.startedAt).toISOString() : null,
                    resets_at: cached.tokenPass.window.resetsAt ? new Date(cached.tokenPass.window.resetsAt).toISOString() : null,
                  }
                : null,
            }
          : null,
      } : null;
      const credits = parseVercelCredits(parsed);
      if (cached.keyId === keyId && credits && typeof cached._lastUpdated === 'string' && Number.isFinite(Date.parse(cached._lastUpdated))) {
        lastSuccess = { ...credits, _lastUpdated: cached._lastUpdated };
        error = '';
      }
    } catch {
      // First start or unreadable cache.
    }
  }

  function read() {
    if (!lastSuccess) {
      return {
        configured: true,
        success: false,
        label,
        error,
        _lastUpdated: null,
        _lastAttempt: lastAttempt,
      };
    }
    const updatedMs = Date.parse(lastSuccess._lastUpdated);
    const expired = !Number.isFinite(updatedMs) || (now() - updatedMs) > staleAfterMs;
    const staleReason = error || (expired ? '额度已超过十分钟未更新' : '');
    return {
      configured: true,
      label,
      ...lastSuccess,
      at: Number.isFinite(updatedMs) ? updatedMs : null,
      success: true,
      _lastAttempt: lastAttempt,
      stale: Boolean(staleReason),
      ...(staleReason ? { staleReason } : {}),
    };
  }

  function save() {
    if (!cachePath || !lastSuccess || !canPersist()) return;
    const tmp = `${cachePath}.${randomUUID()}.tmp`;
    try {
      fs.mkdirSync(path.dirname(cachePath), { recursive: true, mode: 0o700 });
      fs.writeFileSync(tmp, JSON.stringify({ keyId, ...lastSuccess }), { mode: 0o600, flag: 'wx' });
      fs.renameSync(tmp, cachePath);
    } catch {
      try { fs.rmSync(tmp, { force: true }); } catch {}
    }
  }

  async function query() {
    lastAttemptMs = now();
    lastAttempt = new Date(lastAttemptMs).toISOString();
    try {
      const response = await fetchImpl(creditsUrl, {
        method: 'GET',
        headers: { Accept: 'application/json', Authorization: `Bearer ${key}` },
        redirect: 'error',
        signal: AbortSignal.timeout(10_000),
      });
      if (!response.ok) {
        error = httpError(response.status);
        await response.body?.cancel?.().catch(() => {});
      } else {
        const credits = parseVercelCredits(await response.json().catch(() => null));
        if (credits) {
          lastSuccess = { ...credits, _lastUpdated: new Date(now()).toISOString() };
          error = '';
          save();
        } else {
          error = INVALID_RESPONSE;
        }
      }
    } catch (cause) {
      error = ['TimeoutError', 'AbortError'].includes(cause?.name)
        ? 'Vercel 额度查询超时'
        : '无法连接 Vercel 额度接口';
    }
    return read();
  }

  function refresh({ force = false } = {}) {
    if (!force && lastSuccess && !error) {
      const age = now() - Math.max(Date.parse(lastSuccess._lastUpdated) || 0, lastAttemptMs);
      if (age >= 0 && age < freshTtlMs) return Promise.resolve(read());
    }
    if (!inFlight) {
      inFlight = query().finally(() => { inFlight = null; });
    }
    return inFlight;
  }

  return { configured: true, read, refresh };
}
