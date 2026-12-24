import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';

const BALANCE_URL = 'https://api.deepseek.com/user/balance';
const AMOUNT_FIELDS = ['total_balance', 'granted_balance', 'topped_up_balance'];
const INVALID_RESPONSE = 'DeepSeek 返回的余额数据不完整';
const DEFAULT_FRESH_TTL_MS = 60_000;
const DEFAULT_STALE_AFTER_MS = 10 * 60_000;

export function parseDeepSeekBalance(body) {
  if (typeof body?.is_available !== 'boolean' || !Array.isArray(body.balance_infos) || body.balance_infos.length > 4) {
    return null;
  }
  const rows = [];
  for (const item of body.balance_infos) {
    if (!['CNY', 'USD'].includes(item?.currency) || rows.some((row) => row.currency === item.currency)) return null;
    const row = { currency: item.currency };
    for (const field of AMOUNT_FIELDS) {
      const amount = item[field];
      if (typeof amount !== 'string' || !/^-?\d+(?:\.\d+)?$/.test(amount)) return null;
      row[field] = amount;
    }
    rows.push(row);
  }
  return { is_available: body.is_available, balance_infos: rows };
}

function httpError(status) {
  if (status === 401 || status === 403) return `DeepSeek 拒绝访问（HTTP ${status}）`;
  if (status === 429) return 'DeepSeek 查询过于频繁（HTTP 429）';
  return `DeepSeek 余额查询失败（HTTP ${status}）`;
}

export function createDeepSeekMonitor({
  apiKey = '',
  canPersist = () => true,
  stateDir = '',
  fetchImpl = (...args) => globalThis.fetch(...args),
  now = () => Date.now(),
  freshTtlMs = DEFAULT_FRESH_TTL_MS,
  staleAfterMs = DEFAULT_STALE_AFTER_MS,
} = {}) {
  if (typeof apiKey === 'function') {
    let currentKey, monitor;
    const current = () => {
      const key = String(apiKey() || '').trim();
      if (key !== currentKey) {
        currentKey = key;
        monitor = createDeepSeekMonitor({
          apiKey: key, stateDir, fetchImpl, now, freshTtlMs, staleAfterMs,
          canPersist: () => String(apiKey() || '').trim() === key,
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
  const key = String(apiKey || '').trim();
  if (!key) {
    return {
      configured: false,
      read: () => null,
      refresh: async () => null,
    };
  }

  // A replacement key may belong to another account; never present its predecessor's balance.
  const keyId = createHash('sha256').update(key).digest('hex');
  const cachePath = stateDir ? path.join(stateDir, 'deepseek-balance.json') : '';
  let lastSuccess = null;
  let lastAttempt = null;
  let lastAttemptMs = 0;
  let error = '等待首次查询';
  let inFlight = null;

  if (cachePath) {
    try {
      const cached = JSON.parse(fs.readFileSync(cachePath, 'utf8'));
      const balance = parseDeepSeekBalance(cached);
      if (cached.keyId === keyId && balance && typeof cached._lastUpdated === 'string' && Number.isFinite(Date.parse(cached._lastUpdated))) {
        lastSuccess = { ...balance, _lastUpdated: cached._lastUpdated };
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
        error,
        _lastUpdated: null,
        _lastAttempt: lastAttempt,
      };
    }
    const updatedMs = Date.parse(lastSuccess._lastUpdated);
    const expired = !Number.isFinite(updatedMs) || (now() - updatedMs) > staleAfterMs;
    const staleReason = error || (expired ? '余额已超过十分钟未更新' : '');
    return {
      configured: true,
      ...lastSuccess,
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
      const response = await fetchImpl(BALANCE_URL, {
        method: 'GET',
        headers: { Accept: 'application/json', Authorization: `Bearer ${key}` },
        redirect: 'error',
        signal: AbortSignal.timeout(10_000),
      });
      if (!response.ok) {
        error = httpError(response.status);
        await response.body?.cancel?.().catch(() => {});
      } else {
        const balance = parseDeepSeekBalance(await response.json().catch(() => null));
        if (balance) {
          lastSuccess = { ...balance, _lastUpdated: new Date(now()).toISOString() };
          error = '';
          save();
        } else {
          error = INVALID_RESPONSE;
        }
      }
    } catch (cause) {
      error = ['TimeoutError', 'AbortError'].includes(cause?.name)
        ? 'DeepSeek 余额查询超时'
        : '无法连接 DeepSeek 余额接口';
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
