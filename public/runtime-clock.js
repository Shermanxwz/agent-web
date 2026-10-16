// Anchor wall time to the execution host, then advance it monotonically. A
// browser clock adjustment must not freeze or rewind a running official turn.
export class RuntimeClock {
  constructor({ monotonicNow = () => performance.now(), wallNow = () => Date.now() } = {}) {
    this.monotonicNow = monotonicNow;
    this.anchor = { server: wallNow(), local: monotonicNow() };
    this.quality = Infinity;
    this.sampledAt = -Infinity;
  }

  now() { return this.anchor.server + Math.max(0, this.monotonicNow() - this.anchor.local); }

  observe(serverTime, { requestedAt, receivedAt = this.monotonicNow(), precisionMs = 0 } = {}) {
    if (serverTime == null || serverTime === '') return false;
    const server = Number(serverTime);
    if (!Number.isFinite(server) || server <= 0) return false;
    const roundTrip = requestedAt == null ? 0 : Math.max(0, receivedAt - requestedAt);
    const quality = roundTrip + precisionMs;
    // Prefer low-latency samples, but allow recalibration after sleep or a
    // server clock correction. Never persist a browser/host offset across loads.
    if (quality > this.quality && receivedAt - this.sampledAt < 60_000) return false;
    this.anchor = { server: server + roundTrip / 2, local: receivedAt };
    this.quality = quality;
    this.sampledAt = receivedAt;
    return true;
  }

  observeResponse(response, requestedAt) {
    const date = response?.headers?.get?.('date');
    return date ? this.observe(Date.parse(date) + 500, { requestedAt, precisionMs: 1_000 }) : false;
  }
}
