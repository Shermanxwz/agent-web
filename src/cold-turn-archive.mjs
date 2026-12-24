import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { DatabaseSync } from 'node:sqlite';
import { ledgerVersion } from './ledger-reference-scan.mjs';

export const DEFAULT_COLD_TIER_MIN_BYTES = 8 * 1024 * 1024;
export const DEFAULT_COLD_TIER_KEEP_HOT = 16;
export const DEFAULT_COLD_TIER_MIN_TURNS = 24;

const KNOWN_ENGINES = new Set(['agy', 'dsh']);

function normalizeTimestampSec(value, fallback = 0) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return fallback;
  return n > 1e12 ? n / 1000 : n;
}

function extractTurnSessionRefs(turn) {
  const refs = [];
  if (!turn || typeof turn !== 'object') return refs;
  const engines = KNOWN_ENGINES.has(turn.engine) ? [turn.engine] : ['agy', 'dsh'];
  for (const key of ['sessionId', 'engineSessionId', 'nativeSessionId']) {
    const raw = typeof turn[key] === 'string' ? turn[key].trim() : '';
    if (!raw) continue;
    for (const engine of engines) refs.push({ engine, sessionId: raw });
  }
  return refs;
}

export function extractTurnAttachmentPaths(turn) {
  const out = [];
  for (const item of Array.isArray(turn?.items) ? turn.items : []) {
    if (!item || item.type !== 'userMessage') continue;
    const texts = [];
    if (typeof item.text === 'string') texts.push(item.text);
    if (Array.isArray(item.content)) {
      for (const block of item.content) {
        if (typeof block?.text === 'string') texts.push(block.text);
        if (block?.type === 'localImage' && typeof block.path === 'string' && path.isAbsolute(block.path)) {
          out.push(path.resolve(block.path));
        }
      }
    }
    for (const line of texts.join('\n').split(/\r?\n/)) {
      const m = line.match(/^\s*-\s+(\/[^\r\n]+\/\.cweb-uploads\/upload-[^\r\n]+)$/);
      if (m) out.push(path.resolve(m[1].trim()));
    }
  }
  return out;
}

function extractTurnAssetRefs(turn, pathHashes, assetNames) {
  for (const item of Array.isArray(turn?.items) ? turn.items : []) {
    if (!item || item.type !== 'userMessage') continue;
    if (Array.isArray(item.content)) {
      for (const block of item.content) {
        if (block?.type === 'localImage' && typeof block.path === 'string' && block.path) {
          pathHashes.add(crypto.createHash('sha256').update(block.path).digest('hex'));
        }
        for (const key of ['url', 'image_url']) {
          const val = typeof block?.[key] === 'string' ? block[key] : '';
          const m = /\/api\/history-assets\/([a-f0-9]{64}\.(?:png|jpeg|webp|gif|bmp))/.exec(val);
          if (m) assetNames.add(m[1]);
        }
      }
    }
  }
  if (Array.isArray(turn?.cwebSubmittedInputs)) {
    for (const receipt of turn.cwebSubmittedInputs) {
      for (const block of Array.isArray(receipt?.input) ? receipt.input : []) {
        if (block?.type === 'localImage' && typeof block.path === 'string' && block.path) {
          pathHashes.add(crypto.createHash('sha256').update(block.path).digest('hex'));
        }
      }
    }
  }
}

/**
 * Lossless gzip-compressed SQLite archive for older external turns (`<stateDir>/cold-turns.sqlite`).
 * Keeps hot JSON ledgers small and fast to parse while preserving 100% of historical turns,
 * full tool payloads, searchability, and engine session reference graphs.
 */
export class ColdTurnArchive {
  constructor(stateDir) {
    this.stateDir = path.resolve(String(stateDir));
    this.file = path.join(this.stateDir, 'cold-turns.sqlite');
    this.database = null;
  }

  exists() {
    return Boolean(this.database) || fs.existsSync(this.file);
  }

  db({ create = true } = {}) {
    if (this.database) return this.database;
    if (!create && !fs.existsSync(this.file)) return null;
    fs.mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 });
    const db = new DatabaseSync(this.file, { timeout: 5000 });
    try { fs.chmodSync(this.file, 0o600); } catch { /* ignore */ }
    db.exec(`
      PRAGMA busy_timeout=5000;
      PRAGMA journal_mode=WAL;
      PRAGMA synchronous=FULL;
      CREATE TABLE IF NOT EXISTS cold_turns (
        thread_id TEXT NOT NULL,
        turn_id TEXT NOT NULL,
        ordinal INTEGER NOT NULL,
        started_at REAL NOT NULL,
        completed_at REAL,
        status TEXT NOT NULL,
        engine TEXT,
        model TEXT,
        effort TEXT,
        session_id TEXT,
        engine_session_id TEXT,
        native_session_id TEXT,
        raw_bytes INTEGER NOT NULL,
        gz_bytes INTEGER NOT NULL,
        payload_gz BLOB NOT NULL,
        PRIMARY KEY (thread_id, turn_id)
      );
      CREATE INDEX IF NOT EXISTS cold_turns_order ON cold_turns(thread_id, started_at, ordinal);
      CREATE TABLE IF NOT EXISTS cold_turn_refs (
        thread_id TEXT NOT NULL,
        engine TEXT NOT NULL,
        session_id TEXT NOT NULL,
        PRIMARY KEY (thread_id, engine, session_id)
      );
      CREATE INDEX IF NOT EXISTS cold_turn_refs_engine ON cold_turn_refs(engine, session_id);
    `);
    this.database = db;
    return db;
  }

  saveTurns(threadId, turns) {
    const tid = String(threadId || '').trim();
    if (!tid || !Array.isArray(turns) || !turns.length) {
      return { saved: 0, rawBytes: 0, gzBytes: 0, totalCount: this.countForThread(tid) };
    }
    const db = this.db({ create: true });
    let saved = 0;
    let rawBytes = 0;
    let gzBytes = 0;
    db.exec('BEGIN IMMEDIATE');
    try {
      const maxRow = db.prepare('SELECT coalesce(max(ordinal), -1) AS m FROM cold_turns WHERE thread_id = ?').get(tid);
      let nextOrdinal = Number(maxRow?.m ?? -1) + 1;
      const existingStmt = db.prepare('SELECT ordinal FROM cold_turns WHERE thread_id = ? AND turn_id = ?');
      const upsertTurn = db.prepare(`
        INSERT OR REPLACE INTO cold_turns (
          thread_id, turn_id, ordinal, started_at, completed_at, status,
          engine, model, effort, session_id, engine_session_id, native_session_id,
          raw_bytes, gz_bytes, payload_gz
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      const upsertRef = db.prepare(
        'INSERT OR IGNORE INTO cold_turn_refs (thread_id, engine, session_id) VALUES (?, ?, ?)',
      );
      for (let i = 0; i < turns.length; i += 1) {
        const turn = turns[i];
        if (!turn || typeof turn !== 'object') continue;
        const turnId = String(turn.turnId || turn.id || `cold-${nextOrdinal}-${i}`).trim();
        if (!turnId) continue;
        const existing = existingStmt.get(tid, turnId);
        const ordinal = existing ? Number(existing.ordinal) : nextOrdinal++;
        const rawBuf = Buffer.from(JSON.stringify(turn), 'utf8');
        const gzBuf = zlib.gzipSync(rawBuf, { level: 6 });
        const startedAt = normalizeTimestampSec(turn.startedAt || turn.createdAt || turn.completedAt, 0);
        const completedAt = turn.completedAt ? normalizeTimestampSec(turn.completedAt, null) : null;
        upsertTurn.run(
          tid,
          turnId,
          ordinal,
          startedAt,
          completedAt,
          String(turn.status || 'completed'),
          typeof turn.engine === 'string' ? turn.engine : null,
          typeof turn.model === 'string' ? turn.model : null,
          typeof turn.effort === 'string' ? turn.effort : null,
          typeof turn.sessionId === 'string' ? turn.sessionId : null,
          typeof turn.engineSessionId === 'string' ? turn.engineSessionId : null,
          typeof turn.nativeSessionId === 'string' ? turn.nativeSessionId : null,
          rawBuf.length,
          gzBuf.length,
          gzBuf,
        );
        for (const ref of extractTurnSessionRefs(turn)) {
          upsertRef.run(tid, ref.engine, ref.sessionId);
        }
        saved += 1;
        rawBytes += rawBuf.length;
        gzBytes += gzBuf.length;
      }
      db.exec('COMMIT');
    } catch (error) {
      try { db.exec('ROLLBACK'); } catch { /* ignore */ }
      throw error;
    }
    return { saved, rawBytes, gzBytes, totalCount: this.countForThread(tid) };
  }

  threadIds() {
    return this.db({ create: false })?.prepare('SELECT DISTINCT thread_id FROM cold_turns').all().map(row => row.thread_id) || [];
  }

  countForThread(threadId) {
    const tid = String(threadId || '').trim();
    if (!tid) return 0;
    const db = this.db({ create: false });
    if (!db) return 0;
    const row = db.prepare('SELECT count(*) AS c FROM cold_turns WHERE thread_id = ?').get(tid);
    return Number(row?.c || 0);
  }

  listTurnSummariesForThread(threadId) {
    const tid = String(threadId || '').trim();
    if (!tid) return [];
    const db = this.db({ create: false });
    if (!db) return [];
    return db.prepare(
      'SELECT started_at, completed_at, engine, session_id, engine_session_id, native_session_id FROM cold_turns WHERE thread_id = ? ORDER BY ordinal ASC',
    ).all(tid).map((row) => ({
      startedAt: row.started_at,
      completedAt: row.completed_at,
      engine: row.engine || '',
      sessionId: row.session_id || row.engine_session_id || row.native_session_id || '',
    }));
  }

  statsForThread(threadId) {
    const tid = String(threadId || '').trim();
    if (!tid) return { count: 0, rawBytes: 0, gzBytes: 0 };
    const db = this.db({ create: false });
    if (!db) return { count: 0, rawBytes: 0, gzBytes: 0 };
    const row = db.prepare(
      'SELECT count(*) AS c, coalesce(sum(raw_bytes), 0) AS raw_bytes, coalesce(sum(gz_bytes), 0) AS gz_bytes FROM cold_turns WHERE thread_id = ?',
    ).get(tid);
    return {
      count: Number(row?.c || 0),
      rawBytes: Number(row?.raw_bytes || 0),
      gzBytes: Number(row?.gz_bytes || 0),
    };
  }

  listMetadata(threadId) {
    const tid = String(threadId || '').trim();
    if (!tid) return [];
    const db = this.db({ create: false });
    if (!db) return [];
    const rows = db.prepare(
      'SELECT turn_id, started_at, completed_at, engine, model, status FROM cold_turns WHERE thread_id = ? ORDER BY started_at, ordinal, turn_id',
    ).all(tid);
    const store = this;
    return rows.map((row) => ({
      id: row.turn_id,
      startedAt: row.started_at,
      completedAt: row.completed_at,
      status: row.status, engine: row.engine, model: row.model,
      get source() {
        return store.getTurn(tid, row.turn_id);
      },
    }));
  }

  getTurn(threadId, turnId) {
    const tid = String(threadId || '').trim();
    const id = String(turnId || '').trim();
    if (!tid || !id) return null;
    const db = this.db({ create: false });
    if (!db) return null;
    const row = db.prepare('SELECT payload_gz FROM cold_turns WHERE thread_id = ? AND turn_id = ?').get(tid, id);
    if (!row?.payload_gz) return null;
    const buf = Buffer.isBuffer(row.payload_gz) ? row.payload_gz : Buffer.from(row.payload_gz);
    return JSON.parse(zlib.gunzipSync(buf).toString('utf8'));
  }

  getAllTurns(threadId) {
    const tid = String(threadId || '').trim();
    if (!tid) return [];
    const db = this.db({ create: false });
    if (!db) return [];
    const rows = db.prepare(
      'SELECT payload_gz FROM cold_turns WHERE thread_id = ? ORDER BY started_at, ordinal, turn_id',
    ).all(tid);
    const out = [];
    for (const row of rows) {
      if (!row?.payload_gz) continue;
      const buf = Buffer.isBuffer(row.payload_gz) ? row.payload_gz : Buffer.from(row.payload_gz);
      try {
        out.push(JSON.parse(zlib.gunzipSync(buf).toString('utf8')));
      } catch {
        /* skip corrupt payload row */
      }
    }
    return out;
  }

  searchTurns(threadId, query) {
    const needle = String(query || '').trim().toLowerCase();
    if (!needle) return [];
    const tid = String(threadId || '').trim();
    if (!tid) return [];
    const db = this.db({ create: false });
    if (!db) return [];
    const rows = db.prepare(
      'SELECT payload_gz FROM cold_turns WHERE thread_id = ? ORDER BY started_at, ordinal, turn_id',
    ).all(tid);
    const matches = [];
    for (const row of rows) {
      if (!row?.payload_gz) continue;
      const buf = Buffer.isBuffer(row.payload_gz) ? row.payload_gz : Buffer.from(row.payload_gz);
      try {
        const text = zlib.gunzipSync(buf).toString('utf8');
        if (text.toLowerCase().includes(needle)) {
          matches.push(JSON.parse(text));
        }
      } catch {
        /* skip unreadable row */
      }
    }
    return matches;
  }

  collectAllRefs({ exceptThreadId = null } = {}) {
    const refs = { agy: new Set(), dsh: new Set() };
    const db = this.db({ create: false });
    if (!db) return refs;
    for (const row of db.prepare('SELECT engine, session_id FROM cold_turn_refs WHERE ? IS NULL OR thread_id <> ?').all(exceptThreadId, exceptThreadId)) {
      if (refs[row.engine] && typeof row.session_id === 'string' && row.session_id) {
        refs[row.engine].add(row.session_id);
      }
    }
    return refs;
  }

  collectAllAssetRefs({ pathHashes = new Set(), assetNames = new Set(), maxTurns = 10_000 } = {}) {
    const db = this.db({ create: false });
    if (!db) return { complete: true, pathHashes, assetNames };
    const rows = db.prepare('SELECT payload_gz FROM cold_turns').all();
    if (rows.length > maxTurns) return { complete: false, pathHashes, assetNames };
    for (const row of rows) {
      if (!row?.payload_gz) continue;
      const buf = Buffer.isBuffer(row.payload_gz) ? row.payload_gz : Buffer.from(row.payload_gz);
      const turn = JSON.parse(zlib.gunzipSync(buf).toString('utf8'));
      extractTurnAssetRefs(turn, pathHashes, assetNames);
    }
    return { complete: true, pathHashes, assetNames };
  }

  // Resolve references before deleting anything. A failed engine cleanup must
  // leave the archive usable for the next attempt, including cold-only threads.
  async inspectThread(threadId) {
    const tid = String(threadId || '').trim();
    const turns = this.listMetadata(tid);
    const sessionRefs = { agy: new Set(), dsh: new Set() };
    const attachmentPaths = new Set();
    const db = this.db({ create: false });
    if (db && tid) {
      for (const row of db.prepare('SELECT engine, session_id FROM cold_turn_refs WHERE thread_id = ?').all(tid)) {
        if (KNOWN_ENGINES.has(row.engine) && row.session_id) sessionRefs[row.engine].add(row.session_id);
      }
    }
    let yieldAt = Date.now() + 12;
    for (const entry of turns) {
      const turn = entry.source;
      if (!turn) throw new Error('Cold turn unavailable during inspection');
      for (const ref of extractTurnSessionRefs(turn)) sessionRefs[ref.engine].add(ref.sessionId);
      for (const file of extractTurnAttachmentPaths(turn)) attachmentPaths.add(file);
      if (Date.now() >= yieldAt) {
        await new Promise(resolve => setImmediate(resolve));
        yieldAt = Date.now() + 12;
      }
    }
    return { turnIds: turns.map(entry => entry.id), sessionRefs, attachmentPaths };
  }

  deleteThread(threadId, inspected = null) {
    const tid = String(threadId || '').trim();
    const empty = { removedCount: 0, sessionIds: [], sessionRefs: { agy: [], dsh: [] }, attachmentPaths: [] };
    if (!tid) return empty;
    const db = this.db({ create: false });
    if (!db) return empty;
    const sessionRefs = inspected?.sessionRefs || { agy: new Set(), dsh: new Set() };
    const attachmentPaths = inspected?.attachmentPaths || new Set();
    if (!inspected) {
      for (const turn of this.getAllTurns(tid)) {
        for (const ref of extractTurnSessionRefs(turn)) sessionRefs[ref.engine].add(ref.sessionId);
        for (const file of extractTurnAttachmentPaths(turn)) attachmentPaths.add(file);
      }
      for (const row of db.prepare('SELECT engine, session_id FROM cold_turn_refs WHERE thread_id = ?').all(tid)) {
        if (KNOWN_ENGINES.has(row.engine) && row.session_id) sessionRefs[row.engine].add(row.session_id);
      }
    }
    const sessionIds = new Set([...sessionRefs.agy, ...sessionRefs.dsh]);
    db.exec('BEGIN IMMEDIATE');
    try {
      const del = db.prepare('DELETE FROM cold_turns WHERE thread_id = ?').run(tid);
      db.prepare('DELETE FROM cold_turn_refs WHERE thread_id = ?').run(tid);
      db.exec('COMMIT');
      try { db.exec('PRAGMA wal_checkpoint(PASSIVE)'); } catch { /* ignore */ }
      return {
        removedCount: Number(del?.changes || 0),
        sessionIds: [...sessionIds],
        sessionRefs: { agy: [...sessionRefs.agy], dsh: [...sessionRefs.dsh] },
        attachmentPaths: [...attachmentPaths],
      };
    } catch (error) {
      try { db.exec('ROLLBACK'); } catch { /* ignore */ }
      throw error;
    }
  }

  checkpoint() {
    const db = this.db({ create: false });
    if (!db) return;
    try { db.exec('PRAGMA wal_checkpoint(TRUNCATE)'); } catch {
      try { db.exec('PRAGMA wal_checkpoint(PASSIVE)'); } catch { /* ignore */ }
    }
  }

  listThreadIds() {
    const db = this.db({ create: false });
    if (!db) return [];
    const seen = new Set();
    for (const row of db.prepare('SELECT DISTINCT thread_id FROM cold_turns').all()) {
      if (row?.thread_id) seen.add(String(row.thread_id));
    }
    for (const row of db.prepare('SELECT DISTINCT thread_id FROM cold_turn_refs').all()) {
      if (row?.thread_id) seen.add(String(row.thread_id));
    }
    return [...seen];
  }

  maxTimestampSecForThread(threadId) {
    const tid = String(threadId || '').trim();
    if (!tid) return 0;
    const db = this.db({ create: false });
    if (!db) return 0;
    const row = db.prepare('SELECT max(coalesce(completed_at, started_at)) AS ts FROM cold_turns WHERE thread_id = ?').get(tid);
    return normalizeTimestampSec(row?.ts, 0);
  }

  vacuumIfBloated({ minFreeBytes = 8 * 1024 * 1024, dryRun = false } = {}) {
    const db = this.db({ create: false });
    if (!db) return { vacuumed: false, freeBytes: 0, bytesSaved: 0 };
    const freelist = Number(db.prepare('PRAGMA freelist_count').get()?.freelist_count || 0);
    const pageSize = Number(db.prepare('PRAGMA page_size').get()?.page_size || 4096);
    const freeBytes = freelist * pageSize;
    if (freeBytes < Math.max(4096, Number(minFreeBytes) || 8 * 1024 * 1024)) {
      return { vacuumed: false, freeBytes, bytesSaved: 0 };
    }
    if (dryRun) return { vacuumed: true, freeBytes, bytesSaved: freeBytes };
    let before = 0;
    try { before = fs.lstatSync(this.file).size; } catch { /* ignore */ }
    try { db.exec('VACUUM'); } catch { return { vacuumed: false, freeBytes, bytesSaved: 0 }; }
    this.checkpoint();
    let after = before;
    try { after = fs.lstatSync(this.file).size; } catch { /* ignore */ }
    return { vacuumed: true, freeBytes, bytesSaved: Math.max(0, before - after) };
  }

  close() {
    try { this.database?.close(); } catch { /* ignore */ }
    this.database = null;
  }
}

/**
 * Losslessly move older completed turns from an oversized hot JSON ledger into
 * `<stateDir>/cold-turns.sqlite` (gzip-compressed). Fails closed if the ledger
 * changes concurrently or has active in-progress turns in the archival slice.
 */
export function tierLedgerFile({
  ledgerFile,
  stateDir,
  threadId = '',
  keepHotTurns = DEFAULT_COLD_TIER_KEEP_HOT,
  minBytes = DEFAULT_COLD_TIER_MIN_BYTES,
  minTurns = DEFAULT_COLD_TIER_MIN_TURNS,
  dryRun = false,
  archive = null,
} = {}) {
  const file = path.resolve(String(ledgerFile || ''));
  const st = fs.lstatSync(file, { bigint: true });
  if (!st.isFile() || st.isSymbolicLink() || st.nlink !== 1n) {
    return { tiered: false, reason: 'unsafe_file' };
  }
  const bytesBefore = Number(st.size);
  if (bytesBefore < minBytes) {
    return { tiered: false, reason: 'below_min_bytes' };
  }
  const beforeVersion = ledgerVersion(st);
  const tid = String(threadId || path.basename(file, '.json')).trim();
  const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
  const turns = Array.isArray(parsed?.externalTurns) ? parsed.externalTurns : [];
  const keepCount = Math.max(1, Math.trunc(Number(keepHotTurns) || DEFAULT_COLD_TIER_KEEP_HOT));
  const thresholdTurns = Math.max(keepCount + 1, Math.trunc(Number(minTurns) || DEFAULT_COLD_TIER_MIN_TURNS));
  if (turns.length < thresholdTurns) {
    return { tiered: false, reason: 'below_min_turns' };
  }
  const splitTarget = turns.length - keepCount;
  const coldSlice = [];
  for (let i = 0; i < splitTarget; i += 1) {
    const t = turns[i];
    if (!t || typeof t !== 'object') continue;
    if (t.status === 'inProgress') break;
    coldSlice.push(t);
  }
  if (!coldSlice.length) {
    return { tiered: false, reason: 'no_eligible_cold_turns' };
  }
  const hotSlice = turns.slice(coldSlice.length);
  // Cross-engine sync cursors (lastSyncedTurnIndex, last*SyncedTurnCount,
  // compactedAtTurnCount) use absolute (coldTurnCount + hot) coordinates, so
  // moving older turns into cold storage keeps them invariant without shifting.
  const nextDoc = {
    ...parsed,
    coldTurnCount: (Number(parsed.coldTurnCount) || 0) + coldSlice.length,
    externalTurns: hotSlice,
  };
  const nextJson = `${JSON.stringify(nextDoc)}\n`;
  const bytesAfter = Buffer.byteLength(nextJson, 'utf8');
  if (bytesAfter >= bytesBefore) {
    return { tiered: false, reason: 'no_size_reduction' };
  }
  if (dryRun) {
    const estGzBytes = coldSlice.reduce((sum, t) => sum + zlib.gzipSync(Buffer.from(JSON.stringify(t), 'utf8'), { level: 6 }).length, 0);
    return {
      tiered: true,
      dryRun: true,
      threadId: tid,
      turnsArchived: coldSlice.length,
      hotTurnsRemaining: hotSlice.length,
      bytesBefore,
      bytesAfter,
      gzBytesWritten: estGzBytes,
      bytesSaved: Math.max(0, bytesBefore - bytesAfter - estGzBytes),
    };
  }

  const ownedArchive = !archive;
  const store = archive || new ColdTurnArchive(stateDir);
  try {
    const saved = store.saveTurns(tid, coldSlice);
    nextDoc.coldTurnCount = saved.totalCount;
    const finalJson = `${JSON.stringify(nextDoc)}\n`;
    const currentVersion = ledgerVersion(fs.lstatSync(file, { bigint: true }));
    if (currentVersion !== beforeVersion) {
      return { tiered: false, reason: 'source_changed' };
    }
    const tmp = `${file}.${process.pid}.${crypto.randomUUID()}.tmp`;
    let fd = null;
    try {
      fd = fs.openSync(tmp, 'wx', 0o600);
      fs.writeFileSync(fd, finalJson, 'utf8');
      fs.fsyncSync(fd);
      fs.closeSync(fd);
      fd = null;
      const recheck = ledgerVersion(fs.lstatSync(file, { bigint: true }));
      if (recheck !== beforeVersion) {
        fs.rmSync(tmp, { force: true });
        return { tiered: false, reason: 'source_changed' };
      }
      fs.renameSync(tmp, file);
    } catch (error) {
      if (fd !== null) try { fs.closeSync(fd); } catch { /* ignore */ }
      try { fs.rmSync(tmp, { force: true }); } catch { /* ignore */ }
      throw error;
    }
    const finalBytes = Buffer.byteLength(finalJson, 'utf8');
    return {
      tiered: true,
      dryRun: false,
      threadId: tid,
      turnsArchived: coldSlice.length,
      hotTurnsRemaining: hotSlice.length,
      bytesBefore,
      bytesAfter: finalBytes,
      gzBytesWritten: saved.gzBytes,
      bytesSaved: Math.max(0, bytesBefore - finalBytes - saved.gzBytes),
    };
  } finally {
    if (ownedArchive) store.close();
  }
}
