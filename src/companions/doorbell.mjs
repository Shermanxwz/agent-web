/**
 * Blind Long-Poll Doorbell for Meta Muse Official Hook Scripts.
 *
 * Security design:
 * - Zero secrets required in Muse's Hook script (strictly obeys Muse official Hook rules).
 * - Zero PII / message content / thread titles ever returned — ONLY an opaque monotonic integer `seq` + boolean `changed`.
 * - Suspends idle connections up to `wait` seconds (0..55s) with 0 CPU; wakes all waiters in <1ms when `ring()` fires.
 */

const MAX_WAIT_SEC = 55;
const MAX_CONCURRENT_WAITERS = 12;
const RECENT_POLL_MS = 120_000;
const WARM_RECENT_POLL_MS = 65_000;
const MCP_ACTIVITY_ONLINE_MS = 240_000;

export class BlindDoorbell {
  constructor({
    getSeq,
    onStatusChange = null,
    initialLastPollAt = null,
    initialLastMcpActivityAt = null,
    onPersist = null,
  } = {}) {
    this._getSeq = getSeq;
    this._onStatusChange = onStatusChange;
    this._onPersist = typeof onPersist === 'function' ? onPersist : null;
    this._waiters = new Set();
    this._lastPollAt = initialLastPollAt || null;
    this._lastWarmPollAt = null;
    this._lastMcpActivityAt = initialLastMcpActivityAt || null;
    this._lastRingAt = null;
    this._pollCount = 0;
    this._warmPollCount = 0;
    this._ringCount = 0;
    this._statusTimer = null;
    this._warmStatusTimer = null;
    this._mcpStatusTimer = null;
    this._armInitialTimers();
  }

  _armInitialTimers() {
    const now = Date.now();
    const lastPollMs = this._lastPollAt ? Date.parse(this._lastPollAt) : 0;
    if (Number.isFinite(lastPollMs) && lastPollMs > 0 && (now - lastPollMs) < RECENT_POLL_MS) {
      const rem = Math.max(250, RECENT_POLL_MS - (now - lastPollMs));
      this._statusTimer = setTimeout(() => this.emitStatus(), rem);
      this._statusTimer.unref?.();
    }
    const lastMcpMs = this._lastMcpActivityAt ? Date.parse(this._lastMcpActivityAt) : 0;
    if (Number.isFinite(lastMcpMs) && lastMcpMs > 0 && (now - lastMcpMs) < MCP_ACTIVITY_ONLINE_MS) {
      const rem = Math.max(250, MCP_ACTIVITY_ONLINE_MS - (now - lastMcpMs));
      this._mcpStatusTimer = setTimeout(() => this.emitStatus(), rem);
      this._mcpStatusTimer.unref?.();
    }
  }

  hydrateLiveness({ lastPollAt = null, lastMcpActivityAt = null } = {}) {
    if (typeof lastPollAt === 'string' && (!this._lastPollAt || Date.parse(lastPollAt) > Date.parse(this._lastPollAt))) {
      this._lastPollAt = lastPollAt;
    }
    if (typeof lastMcpActivityAt === 'string' && (!this._lastMcpActivityAt || Date.parse(lastMcpActivityAt) > Date.parse(this._lastMcpActivityAt))) {
      this._lastMcpActivityAt = lastMcpActivityAt;
    }
    clearTimeout(this._statusTimer);
    clearTimeout(this._mcpStatusTimer);
    this._armInitialTimers();
  }

  _persistLiveness() {
    if (!this._onPersist) return;
    try {
      this._onPersist({
        lastPollAt: this._lastPollAt,
        lastMcpActivityAt: this._lastMcpActivityAt,
      });
    } catch {}
  }

  getStatus() {
    const now = Date.now();
    const lastPollMs = this._lastPollAt ? Date.parse(this._lastPollAt) : 0;
    const lastWarmPollMs = this._lastWarmPollAt ? Date.parse(this._lastWarmPollAt) : 0;
    const lastMcpMs = this._lastMcpActivityAt ? Date.parse(this._lastMcpActivityAt) : 0;
    let warmActiveWaiters = 0;
    for (const w of this._waiters) {
      if (w.warm) warmActiveWaiters += 1;
    }
    const hookPollOnline = this._waiters.size > 0 || (lastPollMs > 0 && (now - lastPollMs) < RECENT_POLL_MS);
    const mcpActive = lastMcpMs > 0 && (now - lastMcpMs) < MCP_ACTIVITY_ONLINE_MS;
    const online = hookPollOnline || mcpActive;
    const warmOnline = warmActiveWaiters > 0 || (lastWarmPollMs > 0 && (now - lastWarmPollMs) < WARM_RECENT_POLL_MS);
    return {
      seq: this._getSeq(),
      online,
      hookPollOnline,
      mcpActive,
      warmOnline,
      activeWaiters: this._waiters.size,
      warmActiveWaiters,
      lastPollAt: this._lastPollAt,
      lastWarmPollAt: this._lastWarmPollAt,
      lastMcpActivityAt: this._lastMcpActivityAt,
      lastRingAt: this._lastRingAt,
      pollCount: this._pollCount,
      warmPollCount: this._warmPollCount,
      ringCount: this._ringCount,
    };
  }

  recordMcpActivity() {
    const prev = this.getStatus();
    this._lastMcpActivityAt = new Date().toISOString();
    clearTimeout(this._mcpStatusTimer);
    this._mcpStatusTimer = setTimeout(() => this.emitStatus(), MCP_ACTIVITY_ONLINE_MS);
    this._mcpStatusTimer.unref?.();
    this._persistLiveness();
    if (!prev.online || !prev.mcpActive) {
      this.emitStatus();
    }
  }

  _touchActivity({ warm = false } = {}) {
    const nowIso = new Date().toISOString();
    this._lastPollAt = nowIso;
    clearTimeout(this._statusTimer);
    this._statusTimer = setTimeout(() => this.emitStatus(), RECENT_POLL_MS);
    this._statusTimer.unref?.();
    if (warm) {
      this._lastWarmPollAt = nowIso;
      clearTimeout(this._warmStatusTimer);
      this._warmStatusTimer = setTimeout(() => this.emitStatus(), WARM_RECENT_POLL_MS);
      this._warmStatusTimer.unref?.();
    }
    this._persistLiveness();
  }

  ring() {
    const seq = this._getSeq();
    this._lastRingAt = new Date().toISOString();
    this._ringCount += 1;
    const waiters = Array.from(this._waiters);
    this._waiters.clear();
    let anyWarm = false;
    for (const waiter of waiters) {
      if (waiter.warm) anyWarm = true;
      clearTimeout(waiter.timer);
      try {
        waiter.resolve({ seq, changed: seq > waiter.since });
      } catch {
        // ignore
      }
    }
    if (waiters.length) {
      this._touchActivity({ warm: anyWarm });
      if (anyWarm) this.emitStatus();
    }
    return { seq, wokenWaiters: waiters.length };
  }

  async poll({ since = null, waitSec = 25, mode = 'hook', signal = null } = {}) {
    const isWarm = String(mode || '').trim().toLowerCase() === 'warm';
    this._pollCount += 1;
    if (isWarm) this._warmPollCount += 1;
    this._touchActivity({ warm: isWarm });
    const result = this.waitForChange({ since, waitSec, warm: isWarm, signal });
    this.emitStatus();
    return result;
  }

  emitStatus() {
    try { this._onStatusChange?.(this.getStatus()); } catch {}
  }

  waitForChange({ since, waitSec, warm = false, signal }) {
    const currentSeq = this._getSeq();

    // If caller omits `since`, return current baseline immediately so Hook can initialize its cursor without false wake.
    if (since === null || since === undefined || since === '') {
      return { seq: currentSeq, changed: false };
    }
    const parsedSince = Number(since);
    if (!Number.isSafeInteger(parsedSince) || parsedSince < 0) {
      return { seq: currentSeq, changed: false };
    }

    if (currentSeq > parsedSince) {
      return { seq: currentSeq, changed: true };
    }

    const clampedWait = Math.max(0, Math.min(Number(waitSec) || 0, MAX_WAIT_SEC));
    if (clampedWait <= 0) {
      return { seq: currentSeq, changed: false };
    }

    // Evict oldest waiter if too many concurrent polls pile up (prevents FD exhaustion).
    if (this._waiters.size >= MAX_CONCURRENT_WAITERS) {
      const oldest = this._waiters.values().next().value;
      if (oldest) {
        this._waiters.delete(oldest);
        clearTimeout(oldest.timer);
        oldest.resolve({ seq: currentSeq, changed: false, superseded: true });
      }
    }

    return new Promise((resolve) => {
      const waiter = {
        since: parsedSince,
        warm: Boolean(warm),
        resolve,
        timer: null,
      };
      const finish = (result) => {
        if (!this._waiters.has(waiter)) return;
        this._waiters.delete(waiter);
        clearTimeout(waiter.timer);
        if (signal) signal.removeEventListener('abort', onAbort);
        if (!result?.aborted && !result?.closing) {
          this._touchActivity({ warm: waiter.warm });
        }
        resolve(result);
        if (waiter.warm) this.emitStatus();
      };
      const onAbort = () => finish({ seq: this._getSeq(), changed: false, aborted: true });

      waiter.timer = setTimeout(() => {
        const latest = this._getSeq();
        finish({ seq: latest, changed: latest > parsedSince });
      }, clampedWait * 1000);
      waiter.timer.unref?.();

      if (signal) {
        if (signal.aborted) {
          clearTimeout(waiter.timer);
          resolve({ seq: currentSeq, changed: false, aborted: true });
          return;
        }
        signal.addEventListener('abort', onAbort, { once: true });
      }

      this._waiters.add(waiter);
    });
  }

  close() {
    clearTimeout(this._statusTimer);
    clearTimeout(this._warmStatusTimer);
    clearTimeout(this._mcpStatusTimer);
    const seq = this._getSeq();
    for (const waiter of this._waiters) {
      clearTimeout(waiter.timer);
      try { waiter.resolve({ seq, changed: false, closing: true }); } catch {}
    }
    this._waiters.clear();
  }
}
