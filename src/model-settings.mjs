// @ts-check
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

const MAX_SCOPES = 128;
const MAX_THREADS = 512;

/**
 * @param {unknown} collectionId
 * @returns {string}
 */
export function modelScopeKey(collectionId = '') {
  const id = String(collectionId || '').trim();
  return id ? `collection:${id}` : 'default';
}

/**
 * @param {unknown} raw
 * @param {{ allowPinOnly?: boolean }} [options]
 */
function sanitizeEntry(raw, { allowPinOnly = false } = {}) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const record = /** @type {Record<string, unknown>} */ (raw);
  const rawModel = typeof record.model === 'string' ? record.model.trim() : '';
  // Strip removed unofficial cweb/orchestrator model identifiers gracefully.
  const model = rawModel === 'cweb/orchestrator' ? '' : rawModel;
  const pinned = record.pinned === true;
  if (model.length > 160 || (!model && !(allowPinOnly && pinned))) return null;
  const effort = model ? (typeof record.effort === 'string' ? record.effort.trim().toLowerCase().slice(0, 32) : '') : '';
  const updatedAt = Number.isFinite(Number(record.updatedAt)) ? Math.round(Number(record.updatedAt)) : Date.now();
  const pinnedAt = pinned
    ? (Number.isFinite(Number(record.pinnedAt)) && Number(record.pinnedAt) > 0 ? Math.round(Number(record.pinnedAt)) : updatedAt)
    : undefined;
  return {
    model,
    effort,
    updatedAt,
    ...(pinned ? { pinned: true, pinnedAt } : {}),
  };
}

/**
 * @param {Record<string, { model: string, effort: string, updatedAt: number, pinned?: boolean, pinnedAt?: number }>} map
 * @param {number} limit
 */
function trimEntries(map, limit) {
  const entries = Object.entries(map);
  if (entries.length <= limit) return map;
  entries.sort((a, b) => {
    const pinDiff = (a[1]?.pinned ? 1 : 0) - (b[1]?.pinned ? 1 : 0);
    if (pinDiff !== 0) return pinDiff;
    return (a[1]?.updatedAt || 0) - (b[1]?.updatedAt || 0);
  });
  return Object.fromEntries(entries.slice(entries.length - limit));
}

/**
 * @param {unknown} raw
 */
export function normalizeModelSettingsStore(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { scopes: {}, threads: {} };
  const obj = /** @type {Record<string, unknown>} */ (raw);
  /** @type {Record<string, { model: string, effort: string, updatedAt: number }>} */
  const scopes = {};
  /** @type {Record<string, { model: string, effort: string, updatedAt: number, pinned?: boolean, pinnedAt?: number }>} */
  const threads = {};
  if (obj.scopes && typeof obj.scopes === 'object' && !Array.isArray(obj.scopes)) {
    for (const [k, v] of Object.entries(/** @type {Record<string, unknown>} */ (obj.scopes))) {
      if ((k === 'default' || k.startsWith('collection:')) && k.length <= 200) {
        const clean = sanitizeEntry(v);
        if (clean) scopes[k] = clean;
      }
    }
  }
  if (obj.threads && typeof obj.threads === 'object' && !Array.isArray(obj.threads)) {
    for (const [k, v] of Object.entries(/** @type {Record<string, unknown>} */ (obj.threads))) {
      if (k && k.length <= 200) {
        const clean = sanitizeEntry(v, { allowPinOnly: true });
        if (clean) threads[k] = clean;
      }
    }
  }
  return {
    scopes: trimEntries(scopes, MAX_SCOPES),
    threads: trimEntries(threads, MAX_THREADS),
  };
}

/**
 * Gateway-owned model preferences. Keeps the main workspace (`default`) and
 * each project collection (`collection:<id>`) independent while remembering
 * per-thread model choices across browsers and devices.
 */
export class ModelSettingsStore {
  /** @param {string} file */
  constructor(file) {
    this.file = file;
  }

  get() {
    try {
      return normalizeModelSettingsStore(JSON.parse(fs.readFileSync(this.file, 'utf8')));
    } catch (error) {
      if (/** @type {NodeJS.ErrnoException} */ (error).code === 'ENOENT') {
        return { scopes: {}, threads: {} };
      }
      return { scopes: {}, threads: {} };
    }
  }

  /**
   * @param {{ scopeKey?: string, threadId?: string, model?: string | null, effort?: string, pinned?: boolean }} patch
   */
  update(patch) {
    const scopeKey = patch?.scopeKey !== undefined ? String(patch.scopeKey || '').trim() : '';
    if (scopeKey && scopeKey !== 'default' && !scopeKey.startsWith('collection:')) {
      throw Object.assign(new Error('Invalid model scope key.'), { code: 'INVALID_MODEL_SCOPE', status: 400 });
    }
    const threadId = patch?.threadId !== undefined ? String(patch.threadId || '').trim() : '';
    if (threadId.length > 200) {
      throw Object.assign(new Error('Invalid thread identifier.'), { code: 'INVALID_MODEL_SETTINGS', status: 400 });
    }
    if (!scopeKey && !threadId) {
      throw Object.assign(new Error('Model settings update requires scopeKey or threadId.'), { code: 'INVALID_MODEL_SETTINGS', status: 400 });
    }
    const pinOnlyUpdate = Boolean(threadId && !scopeKey && patch?.pinned !== undefined && patch?.model === undefined);
    const clearEntry = patch?.model === null;
    const model = (clearEntry || pinOnlyUpdate) ? '' : String(patch?.model || '').trim();
    if (!clearEntry && !pinOnlyUpdate && (!model || model.length > 160 || model === 'cweb/orchestrator')) {
      throw Object.assign(new Error('Invalid model identifier.'), { code: 'INVALID_MODEL_SETTINGS', status: 400 });
    }
    const effort = String(patch?.effort || '').trim().toLowerCase().slice(0, 32);

    const current = this.get();
    const now = Date.now();
    /** @type {any} */
    let entry = null;
    if (scopeKey) {
      delete current.scopes[scopeKey];
      if (!clearEntry && model) {
        entry = {
          model,
          effort,
          updatedAt: now,
        };
        current.scopes[scopeKey] = entry;
        current.scopes = trimEntries(current.scopes, MAX_SCOPES);
      }
    }
    if (threadId) {
      const prevThread = current.threads[threadId] || null;
      const nextPinned = patch?.pinned !== undefined ? Boolean(patch.pinned) : Boolean(prevThread?.pinned);
      const nextPinnedAt = nextPinned ? (prevThread?.pinned && prevThread?.pinnedAt ? prevThread.pinnedAt : now) : undefined;
      const nextModel = pinOnlyUpdate ? (prevThread?.model || '') : (clearEntry ? '' : model);
      const nextEffort = pinOnlyUpdate ? (prevThread?.effort || '') : (clearEntry ? '' : effort);
      delete current.threads[threadId];
      if (nextModel || nextPinned) {
        const threadEntry = {
          model: nextModel,
          effort: nextEffort,
          updatedAt: now,
          ...(nextPinned ? { pinned: true, pinnedAt: nextPinnedAt } : {}),
        };
        current.threads[threadId] = threadEntry;
        current.threads = trimEntries(current.threads, MAX_THREADS);
        if (!scopeKey) entry = threadEntry;
      } else if (!scopeKey) {
        entry = null;
      }
    }

    fs.mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 });
    const temporary = `${this.file}.${randomUUID()}.tmp`;
    try {
      fs.writeFileSync(temporary, `${JSON.stringify(current)}\n`, { mode: 0o600, flag: 'wx' });
      fs.renameSync(temporary, this.file);
    } finally {
      try { fs.unlinkSync(temporary); } catch { /* renamed or already gone */ }
    }
    return {
      scopeKey: scopeKey || null,
      threadId: threadId || null,
      settings: entry,
      scopes: current.scopes,
      threads: current.threads,
    };
  }

  /**
   * @param {string} threadId
   * @param {boolean} pinned
   */
  setPinned(threadId, pinned) {
    const id = String(threadId || '').trim();
    if (!id || id.length > 200) {
      throw Object.assign(new Error('Invalid thread identifier.'), { code: 'INVALID_MODEL_SETTINGS', status: 400 });
    }
    return this.update({ threadId: id, pinned: Boolean(pinned) });
  }

  /**
   * Remove stale non-pinned thread preferences and deleted collection scopes.
   * @param {{ liveScopeKeys?: Set<string> | null, liveThreadIds?: Set<string> | null, maxStaleThreadAgeMs?: number, now?: number }} [options]
   */
  prune({ liveScopeKeys = null, liveThreadIds = null, maxStaleThreadAgeMs = 30 * 86_400 * 1000, now = Date.now() } = {}) {
    const current = this.get();
    let removedScopes = 0;
    let removedThreads = 0;
    if (liveScopeKeys instanceof Set) {
      for (const scopeKey of Object.keys(current.scopes)) {
        if (scopeKey !== 'default' && scopeKey.startsWith('collection:') && !liveScopeKeys.has(scopeKey)) {
          delete current.scopes[scopeKey];
          removedScopes += 1;
        }
      }
    }
    if (liveThreadIds instanceof Set) {
      const graceMs = Math.max(0, Number(maxStaleThreadAgeMs) || 0);
      for (const [tid, entry] of Object.entries(current.threads)) {
        if (entry?.pinned || liveThreadIds.has(tid)) continue;
        if (now - (Number(entry?.updatedAt) || 0) < graceMs) continue;
        delete current.threads[tid];
        removedThreads += 1;
      }
    }
    if (removedScopes > 0 || removedThreads > 0) {
      fs.mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 });
      const temporary = `${this.file}.${randomUUID()}.tmp`;
      try {
        fs.writeFileSync(temporary, `${JSON.stringify(current)}\n`, { mode: 0o600, flag: 'wx' });
        fs.renameSync(temporary, this.file);
      } finally {
        try { fs.unlinkSync(temporary); } catch { /* renamed or already gone */ }
      }
    }
    return { removedScopes, removedThreads };
  }
}
