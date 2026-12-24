import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

const DEFAULT_FRESH_TTL_MS = 60_000;
const DEFAULT_STALE_AFTER_MS = 10 * 60_000;

export function parseMoney(value) {
  if (typeof value === 'number') return Number.isFinite(value) && value >= 0 ? value : null;
  const text = String(value ?? '').replace(/,/g, '').trim();
  if (!/^(?:USD\s*|US\$\s*|\$\s*)?\d+(?:\.\d+)?(?:\s*USD)?$/i.test(text)) return null;
  const result = Number(text.replace(/USD|US\$|\$/gi, '').trim());
  return Number.isFinite(result) && result >= 0 ? result : null;
}

export function gcloudCreditState(credit, nowMs = Date.now()) {
  const status = String(credit?.status || '').trim().toLowerCase();
  if (['expired', 'used', 'exhausted', 'inactive', 'unavailable', '已用完', '已过期', '过期', '不可用'].includes(status)) {
    return 'inactive';
  }
  if (!['available', 'active', '可用'].includes(status)) return 'unknown';
  const endDate = String(credit?.end_date || '').replace(/年|月/g, '-').replace(/日/g, '').trim();
  const dateOnly = endDate.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/);
  let normalizedEnd = endDate;
  if (dateOnly) {
    const [, year, month, day] = dateOnly;
    normalizedEnd = `${year}-${month.padStart(2, '0')}-${day.padStart(2, '0')}T23:59:59Z`;
    const check = new Date(normalizedEnd);
    if (check.getUTCFullYear() !== Number(year) || check.getUTCMonth() + 1 !== Number(month) || check.getUTCDate() !== Number(day)) {
      return 'unknown';
    }
  }
  const end = normalizedEnd ? Date.parse(normalizedEnd) : NaN;
  if (endDate && !Number.isFinite(end)) return 'unknown';
  if (Number.isFinite(end) && end < nowMs) return 'inactive';
  const startRaw = String(credit?.start_date || '').replace(/年|月/g, '-').replace(/日/g, '').trim();
  const start = startRaw ? Date.parse(startRaw) : NaN;
  if (Number.isFinite(start) && start > nowMs) return 'inactive';
  return 'active';
}

export function summarizeGcloudCredits(credits, nowMs = Date.now()) {
  const list = Array.isArray(credits) ? credits : [];
  const active = list.filter((c) => gcloudCreditState(c, nowMs) === 'active');
  const unknown = list.some((c) => gcloudCreditState(c, nowMs) === 'unknown')
    || active.some((c) => {
      const rem = parseMoney(c.remaining_amount);
      const orig = parseMoney(c.original_amount);
      return rem === null || orig === null || rem > orig;
    });
  const round = (n) => Math.round(n * 100) / 100;
  return {
    total_credit: unknown ? null : round(active.reduce((sum, c) => sum + parseMoney(c.original_amount), 0)),
    remaining_credit: unknown ? null : round(active.reduce((sum, c) => sum + parseMoney(c.remaining_amount), 0)),
    used_credit: unknown ? null : round(active.reduce((sum, c) => sum + parseMoney(c.original_amount) - parseMoney(c.remaining_amount), 0)),
    active_credit_count: active.length,
    completeness: unknown ? 'unknown' : 'complete',
  };
}

function normalizeObservation(raw, nowMs) {
  if (!raw || typeof raw !== 'object') return null;
  const data = { ...raw };
  if (Array.isArray(data.credits) && data.credits.length > 0) {
    const totals = summarizeGcloudCredits(data.credits, nowMs);
    data.totalCredit = totals.total_credit;
    data.remainingCredit = totals.remaining_credit;
    data.usedCredit = totals.used_credit;
    data.activeCreditCount = totals.active_credit_count;
    data.remainingPercent = totals.total_credit > 0
      ? Number(((totals.remaining_credit / totals.total_credit) * 100).toFixed(2))
      : (totals.total_credit === 0 ? 0 : null);
    data.usedPercent = totals.total_credit > 0
      ? Number(((totals.used_credit / totals.total_credit) * 100).toFixed(2))
      : (totals.total_credit === 0 ? 0 : null);
    if (totals.completeness !== 'complete') {
      data.stale = true;
      data.staleReason = data.staleReason || '部分赠金状态或金额未知';
    }
  } else {
    data.bqReady = Boolean(data.bqReady);
    data.bqRowCount = Number.isFinite(Number(data.bqRowCount)) ? Math.max(0, Math.trunc(Number(data.bqRowCount))) : 0;
    data.bqMonthRowCount = Number.isFinite(Number(data.bqMonthRowCount)) ? Math.max(0, Math.trunc(Number(data.bqMonthRowCount))) : 0;
    const parsedNet = parseMoney(data.netCost);
    data.bqHasData = data.bqHasData !== undefined
      ? Boolean(data.bqHasData)
      : Boolean(data.bqReady && (data.bqRowCount > 0 || parsedNet !== null));
    if (data.bqHasData) {
      data.grossCost = parseMoney(data.grossCost);
      data.creditsApplied = parseMoney(data.creditsApplied);
      data.netCost = parsedNet;
      data.todayGrossCost = parseMoney(data.todayGrossCost);
      data.todayCreditsApplied = parseMoney(data.todayCreditsApplied);
      data.todayNetCost = parseMoney(data.todayNetCost);
      data.totalGrossCost = parseMoney(data.totalGrossCost);
      data.totalCreditsApplied = parseMoney(data.totalCreditsApplied);
      data.totalNetCost = parseMoney(data.totalNetCost);
      data.bqServices = Array.isArray(data.bqServices)
        ? data.bqServices
          .filter((s) => s && typeof s.service === 'string' && s.service.trim())
          .map((s) => ({
            service: s.service.trim(),
            gross: parseMoney(s.gross) ?? 0,
            credits: parseMoney(s.credits) ?? 0,
            net: parseMoney(s.net) ?? 0,
          }))
        : [];
      data.bqCredits = Array.isArray(data.bqCredits)
        ? data.bqCredits
          .filter((c) => c && typeof c.name === 'string' && c.name.trim())
          .map((c) => ({
            name: c.name.trim(),
            amount: parseMoney(c.amount) ?? 0,
          }))
        : [];
    } else {
      data.grossCost = null;
      data.creditsApplied = null;
      data.netCost = null;
      data.todayGrossCost = null;
      data.todayCreditsApplied = null;
      data.todayNetCost = null;
      data.totalGrossCost = null;
      data.totalCreditsApplied = null;
      data.totalNetCost = null;
      data.bqServices = [];
      data.bqCredits = [];
    }
  }
  return data;
}

export function createGcloudMonitor({
  googleMonitor,
  stateDir = '',
  now = () => Date.now(),
  freshTtlMs = DEFAULT_FRESH_TTL_MS,
  staleAfterMs = DEFAULT_STALE_AFTER_MS,
} = {}) {
  const cachePath = stateDir ? path.join(stateDir, 'gcloud-usage.json') : '';
  let lastSuccess = null;
  let lastError = '';
  let lastFetchMs = 0;
  let inFlight = null;

  if (cachePath) {
    try {
      const cached = JSON.parse(fs.readFileSync(cachePath, 'utf8'));
      if (cached && cached.success === true) lastSuccess = cached;
    } catch {
      // No saved cache yet.
    }
  }

  function saveCache(data) {
    if (!cachePath || !data) return;
    const tmp = `${cachePath}.${randomUUID()}.tmp`;
    try {
      fs.mkdirSync(path.dirname(cachePath), { recursive: true, mode: 0o700 });
      fs.writeFileSync(tmp, JSON.stringify(data, null, 2), { mode: 0o600, flag: 'wx' });
      fs.renameSync(tmp, cachePath);
    } catch {
      try { fs.rmSync(tmp, { force: true }); } catch {}
    }
  }

  function read() {
    const auth = googleMonitor?.status?.() || { configured: false, error: 'Google monitor unavailable' };
    if (!auth.configured && !lastSuccess) return null;
    const nowMs = now();
    if (!lastSuccess) {
      return {
        success: false,
        stale: true,
        error: lastError || auth.error || 'Google Cloud 官方账单与实例状态暂不可用',
      };
    }
    const normalized = normalizeObservation(lastSuccess, nowMs);
    const updatedMs = Date.parse(normalized._lastUpdated || '');
    const expired = !Number.isFinite(updatedMs) || (nowMs - updatedMs) > staleAfterMs;
    const staleReason = lastError || normalized.staleReason || (expired ? 'Google Cloud 账单数据已超过 10 分钟未更新' : '');
    return {
      ...normalized,
      stale: Boolean(normalized.stale || staleReason),
      ...(staleReason ? { staleReason } : {}),
      ...(auth.error ? { monitorError: auth.error } : {}),
    };
  }

  async function query() {
    lastFetchMs = now();
    try {
      const resp = await googleMonitor.request('/gcloud-monitor/status', { timeoutMs: 12_000 });
      const data = await resp.json().catch(() => null);
      if (!data || data.success !== true) {
        throw new Error(data?.error || 'Google Cloud 监控返回了无效数据');
      }
      const clean = {
        ...data,
        _lastUpdated: data._lastUpdated || new Date(now()).toISOString(),
      };
      delete clean.stale;
      delete clean.staleReason;
      lastSuccess = clean;
      lastError = '';
      saveCache(clean);
    } catch (err) {
      lastError = err?.message || String(err);
    }
    return read();
  }

  function refresh({ force = false } = {}) {
    const auth = googleMonitor?.status?.() || { configured: false };
    if (!auth.configured) return Promise.resolve(read());
    if (!force && lastSuccess && !lastError) {
      const age = now() - Math.max(Date.parse(lastSuccess._lastUpdated || '') || 0, lastFetchMs);
      if (age >= 0 && age < freshTtlMs) return Promise.resolve(read());
    }
    if (!inFlight) {
      inFlight = query().finally(() => { inFlight = null; });
    }
    return inFlight;
  }

  return {
    get configured() { return Boolean(googleMonitor?.status?.()?.configured); },
    read,
    refresh,
  };
}
