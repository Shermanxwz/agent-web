// @ts-check
import { createHash } from 'node:crypto';

const hash = value => createHash('sha256').update(value).digest('hex');
const DIGEST = /^[a-f0-9]{64}$/;

/** Stable, server-tracked leases. Only cookie digests are persisted, never bearer values.
 * Legacy signed cookies can enter once while still valid; an expired/revoked lease never falls back to that path.
 */
export class RollingSessions {
  constructor({ legacy, ttlMs, fingerprint, read = async () => null, write = async (_state) => {}, now = Date.now, max = 4096 }) {
    this.legacy = legacy;
    this.ttlMs = ttlMs;
    this.fingerprint = fingerprint;
    this.read = read;
    this.write = write;
    this.now = now;
    this.max = max;
    this.records = new Map();
    this.pending = Promise.resolve();
  }

  async init() {
    const state = await this.read();
    this.legacy.importState?.(state);
    const rolling = state?.rolling;
    if (rolling?.fingerprint !== this.fingerprint || !rolling.entries || typeof rolling.entries !== 'object') return;
    const now = this.now();
    for (const [key, record] of Object.entries(rolling.entries)) {
      if (this.records.size >= this.max) break;
      if (!DIGEST.test(key) || !record || !Number.isSafeInteger(record.expiresAt)
        || record.expiresAt <= now || typeof record.revoked !== 'boolean') continue;
      this.records.set(key, { expiresAt: Math.min(record.expiresAt, now + this.ttlMs), revoked: record.revoked });
    }
  }

  has(token) {
    if (typeof token !== 'string' || !token || token.length > 1024) return false;
    const record = this.records.get(hash(token));
    if (record) return !record.revoked && record.expiresAt > this.now() && !this.legacy.isRevoked?.(token);
    return this.legacy.has(token);
  }

  set(key, record) {
    const now = this.now();
    for (const [id, entry] of this.records) if (entry.expiresAt <= now && id !== key) this.records.delete(id);
    if (!this.records.has(key) && this.records.size >= this.max) {
      // Never evict a logout tombstone: it must block every in-flight renewal.
      const active = [...this.records].find(([, entry]) => !entry.revoked);
      if (active) this.records.delete(active[0]);
      else throw Object.assign(new Error('Browser session capacity reached'), { status: 503, code: 'SESSION_CAPACITY' });
    }
    this.records.set(key, record);
  }

  exportState() {
    return { ...(this.legacy.exportState?.() || {}), rolling: {
      fingerprint: this.fingerprint, entries: Object.fromEntries(this.records),
    } };
  }

  persist() {
    const saved = this.pending.catch(() => {}).then(() => this.write(this.exportState()));
    this.pending = saved;
    return saved;
  }

  async create() {
    const token = this.legacy.create(), key = hash(token);
    const record = { expiresAt: this.now() + this.ttlMs, revoked: false };
    this.set(key, record);
    try { await this.persist(); }
    catch (error) { if (this.records.get(key) === record) this.records.delete(key); throw error; }
    return token;
  }

  async renew(token) {
    if (!this.has(token)) return false;
    const key = hash(token), previous = this.records.get(key);
    const record = { expiresAt: this.now() + this.ttlMs, revoked: false };
    this.set(key, record);
    try { await this.persist(); }
    catch (error) {
      if (this.records.get(key) === record) {
        if (previous) this.records.set(key, previous);
        else this.records.delete(key);
      }
      throw error;
    }
    return this.has(token); // A concurrent logout always wins; the cookie itself never rotates.
  }

  async revoke(token) {
    if (!this.has(token)) return;
    const key = hash(token);
    this.legacy.revoke ? this.legacy.revoke(token) : this.legacy.delete(token);
    this.set(key, { expiresAt: Math.max(this.records.get(key)?.expiresAt || 0, this.now() + this.ttlMs), revoked: true });
    await this.persist();
  }
}
