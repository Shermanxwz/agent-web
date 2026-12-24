// Platform-owned NeutralThreadStore for engine-neutral multi-agent threads.
// Owns thread identity, metadata, archive state, cwd, search, and pagination
// independently of OpenAI Codex App Server. Existing native ~/.codex threads
// remain 100% untouched and merge seamlessly; if a neutral thread later runs
// a native Codex turn, a backing codexThreadId is lazily attached and mapped
// bidirectionally without duplicating sidebar rows.

import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { engineIdForModel } from './engines/catalog.mjs';
import { compareThreadRecency, timestampMs } from '../public/thread-recency.js';

const STORE_VERSION = 1;
const STORE_FILENAME = 'neutral-threads.json';
const NEUTRAL_CURSOR_PREFIX = 'cweb-neutral:';
const SAFE_ID_RE = /^[A-Za-z0-9._-]+$/;

function nowSec() {
  return Math.floor(Date.now() / 1000);
}

function normalizeEpochSec(value, fallback = nowSec()) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return fallback;
  // Accept either Unix seconds or milliseconds.
  return n > 1e11 ? Math.floor(n / 1000) : Math.floor(n);
}

function normalizeCwd(value) {
  const s = typeof value === 'string' ? value.trim() : '';
  return s ? path.resolve(s) : '';
}

function normalizeCwdFilter(raw) {
  if (!raw) return null;
  if (Array.isArray(raw)) {
    const resolved = raw.map(normalizeCwd).filter(Boolean);
    return resolved.length ? new Set(resolved) : null;
  }
  const single = normalizeCwd(raw);
  return single ? new Set([single]) : null;
}

function normalizeRecord(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const id = typeof raw.id === 'string' ? raw.id.trim() : '';
  if (!id || !SAFE_ID_RE.test(id)) return null;
  const createdAt = normalizeEpochSec(raw.createdAt, nowSec());
  const updatedAt = Math.max(createdAt, normalizeEpochSec(raw.updatedAt, createdAt));
  const model = typeof raw.model === 'string' && raw.model.trim() ? raw.model.trim() : null;
  const engine = typeof raw.engine === 'string' && raw.engine.trim()
    ? raw.engine.trim()
    : (model ? engineIdForModel(model) : 'external');
  const codexThreadId = typeof raw.codexThreadId === 'string' && raw.codexThreadId.trim() && SAFE_ID_RE.test(raw.codexThreadId.trim())
    ? raw.codexThreadId.trim()
    : null;
  return {
    id,
    origin: 'neutral',
    engine,
    model,
    reasoningEffort: typeof raw.reasoningEffort === 'string' && raw.reasoningEffort.trim() ? raw.reasoningEffort.trim() : null,
    name: typeof raw.name === 'string' && raw.name.trim() ? raw.name.trim() : null,
    preview: typeof raw.preview === 'string' ? raw.preview.slice(0, 400) : '',
    cwd: normalizeCwd(raw.cwd),
    createdAt,
    updatedAt,
    archived: Boolean(raw.archived),
    collectionId: typeof raw.collectionId === 'string' && raw.collectionId.trim() ? raw.collectionId.trim() : null,
    projectId: typeof raw.projectId === 'string' && raw.projectId.trim() ? raw.projectId.trim() : null,
    codexThreadId,
  };
}

export class NeutralThreadStore {
  /**
   * @param {string} filePath - Absolute path to `neutral-threads.json`
   */
  constructor(filePath) {
    this.file = path.resolve(String(filePath));
    /** @type {Map<string, ReturnType<typeof normalizeRecord>>} */
    this.records = new Map();
    /** @type {Map<string, string>} codexThreadId -> neutralThreadId */
    this.codexIndex = new Map();
    this._loaded = false;
    this._loadSync();
  }

  _loadSync() {
    this.records.clear();
    this.codexIndex.clear();
    if (!fs.existsSync(this.file)) {
      this._loaded = true;
      return;
    }
    let parsed;
    try {
      parsed = JSON.parse(fs.readFileSync(this.file, 'utf8'));
    } catch (error) {
      throw Object.assign(
        new Error('Neutral thread store unreadable; preserving file for recovery'),
        { code: 'NEUTRAL_THREAD_STORE_CORRUPT', status: 503, cause: error },
      );
    }
    const rawThreads = parsed && typeof parsed === 'object' && parsed.threads && typeof parsed.threads === 'object' && !Array.isArray(parsed.threads)
      ? parsed.threads
      : null;
    if (!rawThreads) {
      throw Object.assign(
        new Error('Invalid neutral thread store shape'),
        { code: 'NEUTRAL_THREAD_STORE_CORRUPT', status: 503 },
      );
    }
    for (const value of Object.values(rawThreads)) {
      const rec = normalizeRecord(value);
      if (!rec) continue;
      this.records.set(rec.id, rec);
      if (rec.codexThreadId) this.codexIndex.set(rec.codexThreadId, rec.id);
    }
    this._loaded = true;
  }

  _persistSync() {
    const dir = path.dirname(this.file);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const payload = {
      version: STORE_VERSION,
      threads: Object.fromEntries([...this.records.entries()]),
    };
    const temp = `${this.file}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
    try {
      fs.writeFileSync(temp, `${JSON.stringify(payload, null, 2)}\n`, { mode: 0o600 });
      fs.renameSync(temp, this.file);
      try { fs.chmodSync(this.file, 0o600); } catch { /* best effort */ }
    } catch (error) {
      try { fs.rmSync(temp, { force: true }); } catch { /* ignore */ }
      throw error;
    }
  }

  /** @param {string} id */
  has(id) {
    const key = String(id || '').trim();
    return Boolean(key && this.records.has(key));
  }

  /** @param {string} id */
  get(id) {
    const key = String(id || '').trim();
    const rec = key ? this.records.get(key) : null;
    return rec ? { ...rec } : null;
  }

  /**
   * Look up the neutral thread ID owning a lazily attached Codex sub-thread.
   * @param {string} codexThreadId
   */
  findByCodexThreadId(codexThreadId) {
    const key = String(codexThreadId || '').trim();
    return key ? (this.codexIndex.get(key) || null) : null;
  }

  /**
   * True when `codexThreadId` is an internal backing thread owned by a neutral thread.
   * @param {string} codexThreadId
   */
  isAttachedCodexThread(codexThreadId) {
    return Boolean(this.findByCodexThreadId(codexThreadId));
  }

  /**
   * Resolve the Codex thread ID to send native Codex RPCs to:
   * - For a neutral thread: returns its lazily attached `codexThreadId` (or `null` if none yet).
   * - For a non-neutral (native Codex) thread: returns `threadId` unchanged.
   * @param {string} threadId
   */
  resolveCodexThreadId(threadId) {
    const key = String(threadId || '').trim();
    if (!key) return null;
    const rec = this.records.get(key);
    if (!rec) return key;
    return rec.codexThreadId || null;
  }

  /**
   * Create and atomically persist a new platform-neutral thread.
   */
  create({
    id = randomUUID(),
    cwd = '',
    model = null,
    reasoningEffort = null,
    name = null,
    preview = '',
    collectionId = null,
    projectId = null,
    createdAt = nowSec(),
  } = {}) {
    const cleanId = String(id || '').trim();
    if (!cleanId || !SAFE_ID_RE.test(cleanId)) {
      throw Object.assign(new Error('Invalid neutral thread id'), { code: 'INVALID_THREAD_ID', status: 400 });
    }
    const ts = normalizeEpochSec(createdAt, nowSec());
    const cleanModel = typeof model === 'string' && model.trim() ? model.trim() : null;
    const rec = normalizeRecord({
      id: cleanId,
      origin: 'neutral',
      engine: cleanModel ? engineIdForModel(cleanModel) : 'external',
      model: cleanModel,
      reasoningEffort: typeof reasoningEffort === 'string' && reasoningEffort.trim() ? reasoningEffort.trim() : null,
      name: typeof name === 'string' && name.trim() ? name.trim() : null,
      preview: typeof preview === 'string' ? preview : '',
      cwd: normalizeCwd(cwd),
      createdAt: ts,
      updatedAt: ts,
      archived: false,
      collectionId,
      projectId,
      codexThreadId: null,
    });
    this.records.set(rec.id, rec);
    this._persistSync();
    return { ...rec };
  }

  /**
   * Patch an existing neutral thread record atomically.
   * @param {string} threadId
   * @param {Record<string, any>} patch
   */
  update(threadId, patch = {}) {
    const key = String(threadId || '').trim();
    const current = this.records.get(key);
    if (!current || !patch || typeof patch !== 'object') return null;
    const next = { ...current };
    let changed = false;

    if (Object.hasOwn(patch, 'name')) {
      const nextName = typeof patch.name === 'string' && patch.name.trim() ? patch.name.trim() : null;
      if (next.name !== nextName) { next.name = nextName; changed = true; }
    }
    if (Object.hasOwn(patch, 'preview')) {
      const nextPreview = typeof patch.preview === 'string' ? patch.preview.slice(0, 400) : '';
      if (next.preview !== nextPreview) { next.preview = nextPreview; changed = true; }
    }
    if (Object.hasOwn(patch, 'cwd')) {
      const nextCwd = normalizeCwd(patch.cwd);
      if (nextCwd && next.cwd !== nextCwd) { next.cwd = nextCwd; changed = true; }
    }
    if (Object.hasOwn(patch, 'model')) {
      const nextModel = typeof patch.model === 'string' && patch.model.trim() ? patch.model.trim() : null;
      if (next.model !== nextModel) {
        next.model = nextModel;
        if (nextModel) next.engine = engineIdForModel(nextModel);
        changed = true;
      }
    }
    if (Object.hasOwn(patch, 'engine')) {
      const nextEngine = typeof patch.engine === 'string' && patch.engine.trim() ? patch.engine.trim() : next.engine;
      if (next.engine !== nextEngine) { next.engine = nextEngine; changed = true; }
    }
    if (Object.hasOwn(patch, 'reasoningEffort')) {
      const nextEffort = typeof patch.reasoningEffort === 'string' && patch.reasoningEffort.trim() ? patch.reasoningEffort.trim() : null;
      if (next.reasoningEffort !== nextEffort) { next.reasoningEffort = nextEffort; changed = true; }
    }
    if (Object.hasOwn(patch, 'collectionId')) {
      const collectionId = String(patch.collectionId || '').trim() || null;
      if (next.collectionId !== collectionId || next.projectId !== collectionId) {
        next.collectionId = next.projectId = collectionId;
        changed = true;
      }
    }
    if (Object.hasOwn(patch, 'archived')) {
      const nextArchived = Boolean(patch.archived);
      if (next.archived !== nextArchived) { next.archived = nextArchived; changed = true; }
    }
    if (Object.hasOwn(patch, 'updatedAt')) {
      const nextUpdated = normalizeEpochSec(patch.updatedAt, nowSec());
      if (nextUpdated > next.updatedAt) { next.updatedAt = nextUpdated; changed = true; }
    }
    if (Object.hasOwn(patch, 'codexThreadId')) {
      const nextCodexId = typeof patch.codexThreadId === 'string' && patch.codexThreadId.trim() && SAFE_ID_RE.test(patch.codexThreadId.trim())
        ? patch.codexThreadId.trim()
        : null;
      if (next.codexThreadId !== nextCodexId) {
        if (next.codexThreadId) this.codexIndex.delete(next.codexThreadId);
        next.codexThreadId = nextCodexId;
        if (nextCodexId) this.codexIndex.set(nextCodexId, next.id);
        changed = true;
      }
    }

    if (changed) {
      this.records.set(key, next);
      this._persistSync();
    }
    return { ...next };
  }

  rename(threadId, name) {
    return this.update(threadId, { name, updatedAt: nowSec() });
  }

  setArchived(threadId, archived) {
    return this.update(threadId, { archived: Boolean(archived) });
  }

  attachCodexThread(threadId, codexThreadId) {
    return this.update(threadId, { codexThreadId });
  }

  touch(threadId, { preview, model, reasoningEffort, updatedAt = nowSec() } = {}) {
    const current = this.records.get(String(threadId || '').trim());
    if (!current) return null;
    const patch = { updatedAt };
    if (preview && !current.preview) patch.preview = String(preview).trim().slice(0, 200);
    if (model) patch.model = model;
    if (reasoningEffort !== undefined) patch.reasoningEffort = reasoningEffort;
    return this.update(threadId, patch);
  }

  remove(threadId) {
    const key = String(threadId || '').trim();
    const current = this.records.get(key);
    if (!current) return null;
    this.records.delete(key);
    if (current.codexThreadId) this.codexIndex.delete(current.codexThreadId);
    this._persistSync();
    return { ...current };
  }

  /**
   * Convert a stored neutral record to the standard wire thread object expected
   * by the Web UI, schedules, and external bridge.
   */
  toWireThread(record, { active = null, queuedCount = 0 } = {}) {
    if (!record) return null;
    return {
      id: record.id,
      name: record.name || null,
      preview: record.preview || '',
      modelProvider: record.engine || 'external',
      createdAt: record.createdAt,
      updatedAt: record.updatedAt,
      status: active ? { type: 'active' } : { type: 'idle' },
      ...(active ? { activeTurnId: active.turnId, activeTurnStartedAt: active.snapshot?.startedAt ?? null } : {}),
      path: null,
      cwd: record.cwd,
      cliVersion: 'neutral',
      source: 'neutralPlatform',
      historyMode: 'paginated',
      archived: Boolean(record.archived),
      origin: 'neutral',
      ...(record.codexThreadId ? { codexThreadId: record.codexThreadId } : {}),
      ...(record.model ? { model: record.model } : {}),
      ...(record.reasoningEffort ? { reasoningEffort: record.reasoningEffort } : {}),
      ...(queuedCount > 0 ? { queuedCount } : {}),
      agentNickname: null,
      agentRole: null,
      gitInfo: null,
      turns: [],
    };
  }

  /**
   * Query neutral threads matching standard `thread/list` params.
   */
  list(params = {}, { activeTurnFor = null, queuedCountFor = null, paginate = false } = {}) {
    const wantArchived = Boolean(params?.archived);
    const cwdSet = normalizeCwdFilter(params?.cwd);
    const includedSet = Array.isArray(params?.includedThreadIds)
      ? new Set(params.includedThreadIds.map((id) => String(id || '').trim()).filter(Boolean))
      : null;
    const searchTerm = typeof params?.searchTerm === 'string' ? params.searchTerm.trim().toLowerCase() : '';

    const matched = [];
    for (const rec of this.records.values()) {
      if (Boolean(rec.archived) !== wantArchived) continue;
      if (includedSet && !includedSet.has(rec.id)) continue;
      if (cwdSet && (!rec.cwd || !cwdSet.has(rec.cwd))) continue;
      if (searchTerm) {
        const hay = `${rec.name || ''}\n${rec.preview || ''}\n${rec.id}`.toLowerCase();
        if (!hay.includes(searchTerm)) continue;
      }
      const active = typeof activeTurnFor === 'function' ? activeTurnFor(rec.id) : null;
      const queuedCount = typeof queuedCountFor === 'function' ? Number(queuedCountFor(rec.id) || 0) : 0;
      matched.push(this.toWireThread(rec, { active, queuedCount }));
    }

    matched.sort((a, b) => compareThreadRecency(a, b, params));

    if (!paginate) {
      return { data: matched, nextCursor: null };
    }

    const limit = Math.max(1, Math.min(500, Number(params?.limit) || 100));
    let offset = 0;
    const cursor = typeof params?.cursor === 'string' ? params.cursor : '';
    if (cursor.startsWith(NEUTRAL_CURSOR_PREFIX)) {
      const parsedOffset = Number.parseInt(cursor.slice(NEUTRAL_CURSOR_PREFIX.length), 10);
      if (Number.isFinite(parsedOffset) && parsedOffset >= 0) offset = parsedOffset;
    }
    const page = matched.slice(offset, offset + limit);
    const nextCursor = offset + page.length < matched.length
      ? `${NEUTRAL_CURSOR_PREFIX}${offset + page.length}`
      : null;
    return { data: page, nextCursor };
  }

  /**
   * Merge platform-owned neutral threads into a native Codex `thread/list` result,
   * folding any lazily-attached backing Codex sub-threads cleanly into their
   * owning neutral thread so there are never duplicate sidebar entries.
   */
  mergeIntoListResult(nativeResult, params = {}, { activeTurnFor = null, queuedCountFor = null, includeNeutral = true } = {}) {
    const key = ['data', 'threads', 'items'].find((k) => Array.isArray(nativeResult?.[k])) || 'data';
    const nativeRows = Array.isArray(nativeResult?.[key]) ? nativeResult[key] : [];

    // Always suppress raw lazily-attached backing Codex sub-thread rows on every page
    // so they never appear as duplicates alongside their owning neutral thread.
    const attachedFold = new Map();
    const filteredNative = [];
    for (const row of nativeRows) {
      if (!row || typeof row !== 'object') continue;
      const rowId = String(row.id || '').trim();
      const ownerNeutralId = rowId ? this.findByCodexThreadId(rowId) : null;
      if (ownerNeutralId) {
        attachedFold.set(ownerNeutralId, row);
        continue;
      }
      filteredNative.push(row);
    }

    // Neutral threads are merged onto the first page (!params.cursor) only when the
    // request does not carry Codex-only scope filters. Subsequent native cursor pages
    // must not re-inject neutral threads that were already returned on page 1.
    const hasNativeCursor = typeof params?.cursor === 'string' && params.cursor.length > 0 && !params.cursor.startsWith(NEUTRAL_CURSOR_PREFIX);
    if (!includeNeutral || hasNativeCursor) {
      return { ...(nativeResult && typeof nativeResult === 'object' ? nativeResult : {}), [key]: filteredNative };
    }

    const seenIds = new Set(filteredNative.map((row) => String(row?.id || '').trim()).filter(Boolean));
    const neutralRows = this.list(params, { activeTurnFor, queuedCountFor, paginate: false }).data;
    const merged = [...filteredNative];
    let addedOrUpdated = attachedFold.size > 0;

    for (const nRow of neutralRows) {
      if (seenIds.has(nRow.id)) continue;
      const folded = attachedFold.get(nRow.id);
      if (folded) {
        const foldedUpdated = Math.floor(timestampMs(folded.updatedAt) / 1000);
        if (foldedUpdated > nRow.updatedAt) nRow.updatedAt = foldedUpdated;
        if (!nRow.preview && typeof folded.preview === 'string' && folded.preview.trim()) {
          nRow.preview = folded.preview.trim();
        }
        if (folded.status?.type === 'active' && nRow.status?.type !== 'active') {
          nRow.status = folded.status;
        }
      }
      merged.push(nRow);
      seenIds.add(nRow.id);
      addedOrUpdated = true;
    }

    if (addedOrUpdated && (!params?.sortKey || ['updated_at', 'created_at'].includes(params.sortKey))) {
      merged.sort((a, b) => compareThreadRecency(a, b, params));
    }

    return { ...(nativeResult && typeof nativeResult === 'object' ? nativeResult : {}), [key]: merged };
  }
}

export function neutralThreadStorePath(stateDir) {
  return path.join(path.resolve(String(stateDir)), STORE_FILENAME);
}
