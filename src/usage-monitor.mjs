import fs from 'node:fs';

/**
 * The Codex account's rate-limit windows for the sidebar meter. One snapshot is shared by every browser. Reads follow
 * the triggers below; a changed snapshot is pushed as a `rateLimitsChanged` event, and the last figures that changed are
 * saved in the state folder, so a restart shows them (marked stale) until a read of this process succeeds.
 */

/** Automatic reads are at least this far apart. */
export const RATE_LIMIT_GAP_MS = 30_000;
/** A manual refresh reads when the last read attempt is older than this. */
export const RATE_LIMIT_REFRESH_AGE_MS = 15_000;
/** A manual refresh waits at most this long for its read. */
export const RATE_LIMIT_REFRESH_WAIT_MS = 10_000;
/** After a turn completes, or a rate-limit notification arrives, the figures are read this long after. */
export const RATE_LIMIT_SETTLE_MS = 3_000;
/** While a browser is connected, the figures are read this often. */
export const RATE_LIMIT_PERIODIC_MS = 5 * 60_000;
/** The state file the last figures that changed are saved in. */
export const RATE_LIMIT_STATE_NAME = 'rate-limits.json';
/** The SSE event that carries a changed snapshot to every browser. */
export const RATE_LIMIT_EVENT = 'rateLimitsChanged';

const MAIN_LIMIT_ID = 'codex';
const WINDOW_KEYS = ['primary', 'secondary'];
const FILE_VERSION = 1;

const finiteOf = (value) => (typeof value === 'number' && Number.isFinite(value) ? value : null);
const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const clampPercent = (value) => Math.min(100, Math.max(0, value));

/**
 * The windows of one RateLimitSnapshot bucket, in the snapshot's shape: the share used (0..100), the length in minutes
 * and the reset time in epoch milliseconds. A window without a usedPercent is left out.
 * @param {Record<string, any>} bucket
 * @returns {RateLimitWindowState[]}
 */
function windowsOf(bucket) {
  const windows = [];
  for (const key of WINDOW_KEYS) {
    const window = isObject(bucket[key]) ? bucket[key] : null;
    const usedPercent = window ? finiteOf(window.usedPercent) : null;
    if (usedPercent === null) continue;
    const resetsAt = finiteOf(window.resetsAt);
    windows.push({
      key,
      usedPercent: clampPercent(usedPercent),
      windowDurationMins: finiteOf(window.windowDurationMins),
      resetsAt: resetsAt === null ? null : resetsAt * 1000,
    });
  }
  return windows;
}

/** @returns {Record<string, any>|null} the bucket when it is the main `codex` bucket */
function mainBucketOf(bucket) {
  return isObject(bucket) && (bucket.limitId ?? MAIN_LIMIT_ID) === MAIN_LIMIT_ID ? bucket : null;
}

/**
 * The windows of an account/rateLimits/read answer, from the main `codex` bucket. An answer without that bucket gives
 * none, and the meter stays hidden.
 * @param {unknown} answer
 * @returns {RateLimitWindowState[]}
 */
export function mainWindowsOf(answer) {
  const buckets = isObject(answer?.rateLimitsByLimitId) ? answer.rateLimitsByLimitId : {};
  const bucket = mainBucketOf(buckets[MAIN_LIMIT_ID] ?? answer?.rateLimits);
  return bucket ? windowsOf(bucket) : [];
}

/**
 * The windows of an account/rateLimits/updated payload.
 * @param {unknown} rateLimits
 * @returns {RateLimitWindowState[]|null} null when the payload reports another limit bucket
 */
export function notifiedWindowsOf(rateLimits) {
  const bucket = mainBucketOf(rateLimits);
  return bucket ? windowsOf(bucket) : null;
}

/**
 * The saved figures of an earlier run.
 * @param {string} file
 * @param {{warn: (message: string) => void}} log
 * @returns {{windows: RateLimitWindowState[], at: number|null}|null} null when there is none or it is not valid
 */
export function loadSavedRateLimits(file, log) {
  let value;
  try {
    value = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (error) {
    if (error?.code !== 'ENOENT') log.warn('saved rate limits are not readable and are ignored');
    return null;
  }
  if (!isObject(value) || value.version !== FILE_VERSION || !Array.isArray(value.windows)) {
    log.warn('saved rate limits are not valid and are ignored');
    return null;
  }
  const windows = [];
  for (const item of value.windows) {
    if (!isObject(item) || !WINDOW_KEYS.includes(item.key) || finiteOf(item.usedPercent) === null) {
      log.warn('saved rate limits are not valid and are ignored');
      return null;
    }
    windows.push({
      key: item.key,
      usedPercent: clampPercent(item.usedPercent),
      windowDurationMins: finiteOf(item.windowDurationMins),
      resetsAt: finiteOf(item.resetsAt),
    });
  }
  return { windows, at: finiteOf(value.at) };
}

function saveRateLimits(file, state) {
  const temporary = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(temporary, JSON.stringify({ version: FILE_VERSION, ...state }), { mode: 0o600 });
  fs.renameSync(temporary, file);
}

/** Resolves with the promise's value, or with nothing once `ms` has passed. Never rejects. */
function settleWithin(promise, ms) {
  let timer = null;
  const limit = new Promise((resolve) => {
    timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
  return Promise.race([promise.catch(() => {}), limit]).finally(() => clearTimeout(timer));
}

/**
 * @typedef {Object} RateLimitWindowState
 * @property {'primary'|'secondary'} key
 * @property {number} usedPercent          0..100
 * @property {number|null} windowDurationMins
 * @property {number|null} resetsAt        epoch milliseconds
 */

/**
 * @typedef {Object} RateLimitMonitorOptions
 * @property {() => Promise<unknown>} read          account/rateLimits/read on the default runtime
 * @property {(snapshot: object) => void} publish   pushes a changed snapshot to every browser
 * @property {string|null} [stateFile]              where the last changed figures are saved
 * @property {() => boolean} [hasClients]           true while a browser is connected
 * @property {{warn: (message: string) => void}} [log]
 * @property {() => number} [now]                   the clock, in epoch milliseconds
 */

/**
 * The account's rate limits, read on the triggers the sidebar meter needs. A snapshot is `{windows, at, stale}`; `at` is
 * when the figures last changed, and `stale` is true after a failed read or after a restart until a read succeeds.
 * `close` stops the timers.
 */
export class RateLimitMonitor {
  /** @type {Required<Omit<RateLimitMonitorOptions, 'now'>>} */
  #options;
  /** @type {() => number} */
  #now;
  /** @type {RateLimitWindowState[]} */
  #windows;
  /** @type {number|null} */
  #at;
  #stale = true;
  /** @type {number|null} the start of the last read attempt, manual or automatic */
  #lastAttempt = null;
  /** @type {Promise<void>|null} the read in flight; at most one */
  #inFlight = null;
  /** @type {ReturnType<typeof setTimeout>|null} */
  #timer = null;
  /** @type {number|null} when the automatic read is due */
  #due = null;
  /** @type {ReturnType<typeof setInterval>} */
  #periodic;
  #closed = false;
  #receiptVersion = 0;

  /** @param {RateLimitMonitorOptions} options */
  constructor({ read, publish, stateFile = null, hasClients = () => false, log = { warn() {} }, now = () => Date.now() }) {
    this.#options = { read, publish, stateFile, hasClients, log };
    this.#now = now;
    const saved = stateFile ? loadSavedRateLimits(stateFile, log) : null;
    this.#windows = saved?.windows ?? [];
    this.#at = saved?.at ?? null;
    this.#periodic = setInterval(() => {
      if (this.#options.hasClients()) this.#request(this.#now());
    }, RATE_LIMIT_PERIODIC_MS);
    this.#periodic.unref?.();
  }

  /** @returns {{windows: RateLimitWindowState[], at: number|null, stale: boolean}} a copy of the current snapshot */
  snapshot() {
    return { windows: this.#windows.map((window) => ({ ...window })), at: this.#at, stale: this.#stale };
  }

  /** The app server is ready: the figures are read now. */
  ready() {
    this.#request(this.#now());
  }

  /** A turn completed: the figures are read once the runtime has settled. */
  turnCompleted() {
    this.#request(this.#now() + RATE_LIMIT_SETTLE_MS);
  }

  /**
   * An account/rateLimits/updated notification: its figures apply at once, and the figures are read again shortly after.
   * @param {unknown} rateLimits the notification's rateLimits
   */
  notified(rateLimits) {
    const windows = notifiedWindowsOf(rateLimits);
    if (windows !== null) { this.#receiptVersion++; this.#commit(windows, false); }
    this.#request(this.#now() + RATE_LIMIT_SETTLE_MS);
  }

  /**
   * A manual refresh: a read starts when the last attempt is more than 15 s old, and this waits for it at most 10 s.
   * Otherwise the current snapshot answers at once.
   * @returns {Promise<ReturnType<RateLimitMonitor['snapshot']>>}
   */
  async refresh() {
    const last = this.#lastAttempt;
    if (this.#inFlight !== null || last === null || this.#now() - last > RATE_LIMIT_REFRESH_AGE_MS) {
      await settleWithin(this.#read(), RATE_LIMIT_REFRESH_WAIT_MS);
    }
    return this.snapshot();
  }

  /** Stops the timers. A read in flight finishes without publishing. Safe to call twice. */
  close() {
    this.#closed = true;
    clearTimeout(this.#timer);
    this.#timer = null;
    this.#due = null;
    clearInterval(this.#periodic);
  }

  /**
   * Asks for an automatic read no earlier than `dueAt`, and no earlier than the end of the gap after the last attempt.
   * A read already due at or after that time covers the request, so requests coalesce into one read.
   * @param {number} dueAt
   */
  #request(dueAt) {
    if (this.#closed) return;
    const gapEnd = this.#lastAttempt === null ? 0 : this.#lastAttempt + RATE_LIMIT_GAP_MS;
    const due = Math.max(dueAt, gapEnd);
    if (this.#due !== null && this.#due >= due) return;
    clearTimeout(this.#timer);
    this.#due = due;
    this.#timer = setTimeout(() => this.#fire(), Math.max(0, due - this.#now()));
    this.#timer.unref?.();
  }

  /** The automatic read is due. A read still in flight answers the request once it has settled. */
  #fire() {
    this.#timer = null;
    this.#due = null;
    if (this.#closed) return;
    if (this.#inFlight !== null) {
      void this.#inFlight.then(() => this.#request(this.#now()));
      return;
    }
    void this.#read();
  }

  /**
   * Starts a read unless one is in flight, and returns it. It never rejects.
   * @returns {Promise<void>}
   */
  #read() {
    if (this.#inFlight === null) {
      this.#lastAttempt = this.#now();
      this.#inFlight = this.#attempt().finally(() => {
        this.#inFlight = null;
      });
    }
    return this.#inFlight;
  }

  /** One read. A failure keeps the figures and marks them stale; the error is logged by name only. */
  async #attempt() {
    const receiptVersion = this.#receiptVersion;
    try {
      const windows = mainWindowsOf(await this.#options.read());
      if (receiptVersion === this.#receiptVersion) this.#commit(windows, false);
    } catch (error) {
      this.#options.log.warn(`rate limits not read: ${error?.code || error?.name || 'error'}`);
      this.#commit(this.#windows, true);
      // A failed read (an app server still starting, say) is tried again once the gap has passed, while a page is open.
      if (this.#options.hasClients()) this.#request(this.#now() + RATE_LIMIT_GAP_MS);
    }
  }

  /**
   * Replaces the snapshot. Only a change of figures or of the stale flag is published; a change of figures is also saved.
   * @param {RateLimitWindowState[]} windows
   * @param {boolean} stale
   */
  #commit(windows, stale) {
    if (this.#closed) return;
    const changed = JSON.stringify(windows) !== JSON.stringify(this.#windows);
    if (!changed && stale === this.#stale) return;
    if (changed) {
      this.#windows = windows;
      this.#at = this.#now();
      this.#save();
    }
    this.#stale = stale;
    this.#options.publish(this.snapshot());
  }

  #save() {
    const file = this.#options.stateFile;
    if (!file) return;
    try {
      saveRateLimits(file, { at: this.#at, windows: this.#windows });
    } catch (error) {
      this.#options.log.warn(`rate limits could not be saved: ${error?.code || 'error'}`);
    }
  }
}
