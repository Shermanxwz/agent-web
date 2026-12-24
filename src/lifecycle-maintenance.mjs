import { scanLedgerReferences, ledgerVersion, pruneReferenceReceipts } from './ledger-reference-scan.mjs';
import { removeOwnedLocalTree } from './local-tree-removal.mjs';
import {
  ColdTurnArchive,
  tierLedgerFile,
  DEFAULT_COLD_TIER_MIN_BYTES,
  DEFAULT_COLD_TIER_KEEP_HOT,
  DEFAULT_COLD_TIER_MIN_TURNS,
} from './cold-turn-archive.mjs';
import { HistoryAssets } from './history-assets.mjs';
import { NeutralThreadStore, neutralThreadStorePath } from './neutral-thread-store.mjs';
import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import readline from 'node:readline';
import { promisify } from 'node:util';
import zlib from 'node:zlib';

const execFileAsync = promisify(execFile);

const DAY_SEC = 86_400;
const DEFAULT_RETENTION_DAYS = 14;
const DEFAULT_ORPHAN_RETENTION_DAYS = 3;
const DEFAULT_COMPACTED_RETENTION_DAYS = 1;
const DEFAULT_KEEP_RECENT_TURNS = 20;
const DEFAULT_DORMANT_DAYS = 30;
const DEFAULT_DORMANT_KEEP_TURNS = 15;
const AGY_ONLINE_SYSLOG_DAYS = 2;
const AGY_SYSLOG_RETENTION_DAYS = 14;
const AGY_CLI_LOG_DAYS = 3;
const AGY_CRASH_DAYS = 7;
const AGY_STALE_TMP_HOURS = 24;
const AGY_SYSLOG_MAX_BYTES = 65_536;
const AGY_SYSLOG_HEAD_TAIL_CHARS = 4_096;
const AGY_SCRATCH_DAYS = 7;
const AGY_CHUNK_RETENTION_DAYS = 7;
const AGY_CHUNK_KEEP_RECENT = 8;
const AGY_LOG_MEDIA_RETENTION_DAYS = 14;
const AGY_FULL_LOG_COMPRESS_BYTES = 16 * 1024 * 1024;
const AGY_FULL_LOG_COMPRESS_DAYS = 7;
const AGY_FULL_LOG_GZ_RETENTION_DAYS = 30;
const AGY_DB_WAL_CHECKPOINT_BYTES = 4 * 1024 * 1024;
const AGY_COMPACT_MIN_BYTES = 16 * 1024 * 1024;
const AGY_COMPACT_IDLE_MINS = 30;
const AGY_COMPACT_MAX_PER_RUN = 5;
const AGY_COMPACT_TIMEOUT_MS = 60_000;
const AGY_PRECOMPACT_BACKUP_DAYS = 3;
const CODEX_LOG_DB_DAYS = 3;
const CODEX_LOG_WAL_CHECKPOINT_BYTES = 4 * 1024 * 1024;
const CODEX_HISTORY_VACUUM_MIN_FREE_BYTES = 16 * 1024 * 1024;
const CODEX_HISTORY_VACUUM_MIN_FREE_RATIO = 0.15;
const STATE_STDERR_LOG_MAX_BYTES = 1024 * 1024;
const STATE_STDERR_LOG_IDLE_HOURS = 24;
const CODEX_PLUGIN_CACHE_DAYS = 3;
const CODEX_CACHE_DAYS = 30;
const CODEX_DOT_TMP_HOURS = 24;
const CODEX_TMP_DAYS = 7;
const DSH_PATCH_HOURS = 24;
const EPHEMERAL_DAYS = 7;
const DEFAULT_MAX_TOOL_BYTES = 4_096;
const DEFAULT_HEAD_TAIL_CHARS = 1_024;
const DEFAULT_MAX_INLINE_IMAGE_CHARS = 16_384;
const SUMMARY_MAX_WINDOW_DAYS = 30;
const DEFAULT_REGISTERED_ASSET_ORPHAN_DAYS = 14;
const DEFAULT_ARCHIVED_SESSION_MAX_DELETES = 25;
const ARCHIVED_THREAD_SOURCE_KINDS = [
  'cli', 'vscode', 'exec', 'appServer',
  'subAgent', 'subAgentReview', 'subAgentCompact', 'subAgentThreadSpawn', 'subAgentOther',
  'unknown',
];

const FORBIDDEN_PREFIXES = ['/mnt/', '/media/', '/opt/data/CloudDrive'];
const REMOTE_FSTYPES = new Set([
  'fuse', 'fuse.sshfs', 'fuse.rclone', 'fuse.clouddrive', 'nfs', 'nfs4',
  'cifs', 'smb3', 'smbfs', '9p', 'ceph', 'glusterfs',
]);
const DATA_IMAGE_RE = /data:image\/[A-Za-z0-9.+-]+;base64,[A-Za-z0-9+/=\s]{16384,}/g;
const STALE_LEDGER_TMP_RE = /^.+\.json\.\d+\.[A-Za-z0-9_-]+\.tmp$/;
const HISTORY_ASSET_URL_RE = /\/api\/history-assets\/([a-f0-9]{64}\.(?:png|jpeg|webp|gif|bmp))/g;

let sqliteDatabaseSyncPromise = null;
async function getDatabaseSync() {
  if (!sqliteDatabaseSyncPromise) {
    sqliteDatabaseSyncPromise = import('node:sqlite')
      .then((m) => (typeof m?.DatabaseSync === 'function' ? m.DatabaseSync : null))
      .catch(() => null);
  }
  return sqliteDatabaseSyncPromise;
}

/** Read mount points from /proc/self/mountinfo so remote/FUSE/bind mounts are never crossed. */
export function loadForbiddenMounts(mountinfoPath = '/proc/self/mountinfo') {
  const remoteMounts = new Set();
  const allMountPoints = [];
  try {
    const raw = fs.readFileSync(mountinfoPath, 'utf8');
    for (const line of raw.split(/\r?\n/)) {
      if (!line) continue;
      const sep = line.indexOf(' - ');
      if (sep < 0) throw new Error('Incomplete mount table');
      const left = line.slice(0, sep).split(' ');
      const right = line.slice(sep + 3).split(' ');
      if (!left[4]?.startsWith('/') || !right[0]) throw new Error('Invalid mount entry');
      const mountPoint = path.resolve(left[4].replace(/\\(040|011|012|134)/g, (_, n) => String.fromCharCode(parseInt(n, 8))));
      const fsType = right[0];
      allMountPoints.push(mountPoint);
      if (mountPoint !== '/' && (REMOTE_FSTYPES.has(fsType) || fsType.startsWith('fuse.') || left[3] !== '/')) {
        remoteMounts.add(mountPoint.endsWith('/') ? mountPoint : `${mountPoint}/`);
      }
    }
    if (!allMountPoints.includes('/')) throw new Error('Mount root unavailable');
  } catch {
    // Missing topology is not evidence that a destructive walk is local.
    return { prefixes: FORBIDDEN_PREFIXES, mountPoints: [], unavailable: true };
  }
  return {
    prefixes: [...new Set([...FORBIDDEN_PREFIXES, ...remoteMounts])].sort(),
    mountPoints: [...new Set(allMountPoints)].filter((m) => m !== '/'),
  };
}

export function isSafeLocalPath(targetPath, badMounts = null) {
  if (typeof targetPath !== 'string' || !targetPath) return false;
  if (badMounts?.unavailable) return false;
  const abs = path.resolve(targetPath);
  // Inspect ancestors before touching the leaf: a parent symlink can lead to
  // cloud storage even when the leaf itself is an ordinary directory.
  const prefixes = Array.isArray(badMounts) ? badMounts : (badMounts?.prefixes || FORBIDDEN_PREFIXES);
  for (const prefix of prefixes) {
    const clean = prefix.replace(/\/+$/, '');
    if (abs === clean || abs.startsWith(`${clean}/`)) return false;
  }
  const mounts = badMounts?.mountPoints || [];
  let current = path.parse(abs).root;
  for (const part of abs.slice(current.length).split(path.sep).filter(Boolean)) {
    current = path.join(current, part);
    if (mounts.includes(current)) return false;
    try { if (fs.lstatSync(current).isSymbolicLink()) return false; }
    catch (error) { if (error.code === 'ENOENT') return true; return false; }
  }
  return true;
}

function isNestedMount(dirPath, rootDev, badMounts) {
  try {
    const st = fs.lstatSync(dirPath);
    if (st.isSymbolicLink() || st.dev !== rootDev) return true;
    const mountPoints = badMounts?.mountPoints || [];
    const abs = path.resolve(dirPath);
    if (mountPoints.includes(abs)) return true;
    return !isSafeLocalPath(abs, badMounts);
  } catch {
    return true;
  }
}

// Inspect directory entries before descending. A .git file (linked worktree)
// or a dangling marker symlink is just as important as a .git directory.
const AGY_SCRATCH_MARKERS = new Set(['.git', '.keep', '.log-cleanup.keep']);

function walkLocalFiles(rootDir, badMounts, maxDepth = 12, preserveDir = null) {
  const out = [];
  const deadline = Date.now() + 2000; let visited = 0;
  if (!isSafeLocalPath(rootDir, badMounts)) return out;
  let rootStat;
  try {
    rootStat = fs.lstatSync(rootDir);
    if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) return out;
  } catch {
    return out;
  }
  const visit = (dir, depth) => {
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    if (preserveDir?.(dir, entries)) return;
    for (const ent of entries) {
      if (++visited > 50_000 || Date.now() > deadline) throw new Error('Local inventory budget reached');
      const full = path.join(dir, ent.name);
      if (ent.isSymbolicLink() || !isSafeLocalPath(full, badMounts)) continue;
      let st;
      try { st = fs.lstatSync(full); } catch { continue; }
      if (st.isSymbolicLink() || st.dev !== rootStat.dev) continue;
      if (st.isDirectory()) {
        if (depth < maxDepth && !isNestedMount(full, rootStat.dev, badMounts)) {
          visit(full, depth + 1);
        }
      } else if (st.isFile()) {
        out.push({ path: full, stat: st });
      }
    }
  };
  visit(path.resolve(rootDir), 0);
  return out;
}

function dirStats(dirPath, badMounts, preserveDir = null) {
  let newestMtimeSec = 0;
  let totalBytes = 0;
  const deadline = Date.now() + 2000; let visited = 0;
  if (!isSafeLocalPath(dirPath, badMounts)) return { newestMtimeSec: Infinity, totalBytes: 0 };
  let rootStat;
  try {
    rootStat = fs.lstatSync(dirPath);
    if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) return { newestMtimeSec: Infinity, totalBytes: 0 };
    newestMtimeSec = rootStat.mtimeMs / 1000;
  } catch {
    return { newestMtimeSec: Infinity, totalBytes: 0 };
  }
  const visit = (dir) => {
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { newestMtimeSec = Infinity; return; }
    if (preserveDir?.(dir, entries)) { newestMtimeSec = Infinity; return; }
    for (const ent of entries) {
      if (++visited > 50_000 || Date.now() > deadline) { newestMtimeSec = Infinity; return; }
      const full = path.join(dir, ent.name);
      if (ent.isSymbolicLink() || !isSafeLocalPath(full, badMounts)) continue;
      let st;
      try { st = fs.lstatSync(full); } catch { newestMtimeSec = Infinity; continue; }
      if (st.isSymbolicLink() || st.dev !== rootStat.dev) continue;
      const mt = st.mtimeMs / 1000;
      if (mt > newestMtimeSec) newestMtimeSec = mt;
      if (st.isDirectory()) {
        if (!isNestedMount(full, rootStat.dev, badMounts)) visit(full);
      } else if (st.isFile()) {
        totalBytes += st.size;
      }
    }
  };
  visit(path.resolve(dirPath));
  return { newestMtimeSec, totalBytes };
}

function pruneEmptyAgedDirs(rootDir, cutoffSec, badMounts) {
  if (!isSafeLocalPath(rootDir, badMounts)) return;
  let rootStat;
  try {
    rootStat = fs.lstatSync(rootDir);
    if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) return;
  } catch {
    return;
  }
  const visit = (dir, depth, isRoot) => {
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const ent of entries) {
      if (!ent.isDirectory() || ent.isSymbolicLink()) continue;
      const child = path.join(dir, ent.name);
      if (depth >= 6 || isNestedMount(child, rootStat.dev, badMounts)) continue;
      visit(child, depth + 1, false);
    }
    if (isRoot) return;
    try {
      const st = fs.lstatSync(dir);
      if (st.isSymbolicLink() || !st.isDirectory() || st.dev !== rootStat.dev) return;
      if (st.mtimeMs / 1000 < cutoffSec && fs.readdirSync(dir).length === 0) {
        fs.rmdirSync(dir);
      }
    } catch { /* ignore */ }
  };
  visit(path.resolve(rootDir), 0, true);
}

function shanghaiDayString(tsSec) {
  const formatter = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  });
  return formatter.format(new Date(tsSec * 1000));
}

/** Reads MemoryBridge daily-summary checkpoint state so un-summarized data is never pruned. */
export class SummaryGate {
  constructor({ enabled = false, completedKeys = new Set(), completedAt = new Map(), maxCompletedDay = '' } = {}) {
    this.enabled = Boolean(enabled);
    this.completedKeys = completedKeys;
    this.completedAt = completedAt;
    this.maxCompletedDay = maxCompletedDay;
  }

  static load(statePath) {
    if (!statePath) return new SummaryGate({ enabled: false });
    try {
      const st = fs.lstatSync(statePath);
      if (st.isSymbolicLink() || !st.isFile()) return new SummaryGate({ enabled: false });
      const raw = JSON.parse(fs.readFileSync(statePath, 'utf8'));
      const completed = raw?.completed;
      if (!completed || typeof completed !== 'object' || Array.isArray(completed)) {
        return new SummaryGate({ enabled: false });
      }
      const keys = Object.keys(completed);
      if (!keys.length) return new SummaryGate({ enabled: false });
      let maxDay = '';
      for (const k of keys) {
        const day = k.split(':', 1)[0];
        if (/^\d{4}-\d{2}-\d{2}$/.test(day) && day > maxDay) maxDay = day;
      }
      const completedAt = new Map(keys.map(key => [key, Date.parse(completed[key]?.completed_at || '') / 1000]));
      return new SummaryGate({ enabled: true, completedKeys: new Set(keys), completedAt, maxCompletedDay: maxDay });
    } catch {
      return new SummaryGate({ enabled: false });
    }
  }

  allowsTs(tsSec, nowSec, { agent = '', sessionId = '' } = {}) {
    if (!this.enabled) return false;

    const day = shanghaiDayString(tsSec);
    const key = `${day}:${agent}:${sessionId}`;
    const completed = this.completedAt.get(key);
    // A receipt from before the last source modification cannot cover later
    // replies, even when the session and calendar day are unchanged.
    if (agent && sessionId && this.completedKeys.has(key) && Number.isFinite(completed) && completed >= tsSec) return true;
    if (this.maxCompletedDay === '9999-12-31') return true;
    return false;
  }

  allowsDayMap(dayMaxTsMap, latestContentTsSec, { agent = '', sessionId = '' } = {}) {
    if (!this.enabled) return false;
    if (this.maxCompletedDay === '9999-12-31') return true;
    if (!agent || !sessionId || !(dayMaxTsMap instanceof Map) || dayMaxTsMap.size === 0) return false;
    let maxReceiptTs = -Infinity;
    for (const [day, dayMaxTs] of dayMaxTsMap) {
      const key = `${day}:${agent}:${sessionId}`;
      const completed = this.completedAt.get(key);
      if (!this.completedKeys.has(key) || !Number.isFinite(completed) || completed < dayMaxTs) {
        return false;
      }
      if (completed > maxReceiptTs) maxReceiptTs = completed;
    }
    if (Number.isFinite(latestContentTsSec) && maxReceiptTs < latestContentTsSec) return false;
    return true;
  }
}

function collectDbSidecars(convDir, sid, badMounts) {
  const dbPath = path.join(convDir, `${sid}.db`);
  const sidecars = [];
  let newestMtimeSec = 0;
  let totalBytes = 0;
  for (const sfx of ['', '-wal', '-shm']) {
    const sp = `${dbPath}${sfx}`;
    if (!fs.existsSync(sp)) continue;
    if (!isSafeLocalPath(sp, badMounts)) return { dbPath, sidecars: [], newestMtimeSec: Infinity, totalBytes: 0, unsafe: true };
    try {
      const sst = fs.lstatSync(sp);
      if (sst.isSymbolicLink() || !sst.isFile() || sst.nlink !== 1) {
        return { dbPath, sidecars: [], newestMtimeSec: Infinity, totalBytes: 0, unsafe: true };
      }
      newestMtimeSec = Math.max(newestMtimeSec, sst.mtimeMs / 1000);
      totalBytes += sst.size;
      sidecars.push(sp);
    } catch {
      return { dbPath, sidecars: [], newestMtimeSec: Infinity, totalBytes: 0, unsafe: true };
    }
  }
  return { dbPath, sidecars, newestMtimeSec, totalBytes, unsafe: false };
}

function removeDbSidecars(convDir, sid, badMounts) {
  const dbPath = path.join(convDir, `${sid}.db`);
  for (const sfx of ['', '-wal', '-shm']) {
    const sp = `${dbPath}${sfx}`;
    if (!isSafeLocalPath(sp, badMounts)) continue;
    try {
      const sst = fs.lstatSync(sp);
      if (!sst.isSymbolicLink() && sst.isFile() && sst.nlink === 1) {
        fs.rmSync(sp, { force: true });
      }
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error;
    }
  }
}

function collectPrecompactBackup(precompactDir, sid, badMounts) {
  const dbInfo = collectDbSidecars(precompactDir, sid, badMounts);
  if (dbInfo.unsafe) return { exists: false, newestMtimeSec: Infinity, totalBytes: 0, unsafe: true, dirPath: null };
  let newestMtimeSec = dbInfo.newestMtimeSec;
  let totalBytes = dbInfo.totalBytes;
  let dirPath = null;
  const subDir = path.join(precompactDir, sid);
  if (fs.existsSync(subDir)) {
    if (!isSafeLocalPath(subDir, badMounts)) {
      return { exists: false, newestMtimeSec: Infinity, totalBytes: 0, unsafe: true, dirPath: null };
    }
    try {
      const st = fs.lstatSync(subDir);
      if (st.isSymbolicLink()) {
        return { exists: false, newestMtimeSec: Infinity, totalBytes: 0, unsafe: true, dirPath: null };
      }
      if (st.isDirectory()) {
        const ds = dirStats(subDir, badMounts);
        newestMtimeSec = Math.max(newestMtimeSec, ds.newestMtimeSec);
        totalBytes += ds.totalBytes;
        dirPath = subDir;
      } else if (st.isFile() && st.nlink === 1) {
        newestMtimeSec = Math.max(newestMtimeSec, st.mtimeMs / 1000);
        totalBytes += st.size;
        dirPath = subDir;
      } else {
        return { exists: false, newestMtimeSec: Infinity, totalBytes: 0, unsafe: true, dirPath: null };
      }
    } catch {
      return { exists: false, newestMtimeSec: Infinity, totalBytes: 0, unsafe: true, dirPath: null };
    }
  }
  return {
    exists: dbInfo.sidecars.length > 0 || Boolean(dirPath),
    newestMtimeSec,
    totalBytes,
    unsafe: false,
    dirPath,
  };
}

async function removePrecompactBackup(precompactDir, sid, badMounts) {
  removeDbSidecars(precompactDir, sid, badMounts);
  const subDir = path.join(precompactDir, sid);
  if (fs.existsSync(subDir) && isSafeLocalPath(subDir, badMounts)) {
    await removeOwnedLocalTree(subDir);
  }
}

async function defaultRunAgyConversationsCompact({ agyBin, geminiHome, sids, timeoutMs = AGY_COMPACT_TIMEOUT_MS }) {
  if (!agyBin || !Array.isArray(sids) || sids.length === 0) return { ok: false, skipped: true };
  if (path.basename(geminiHome) !== '.gemini') return { ok: false, skipped: true };
  const homeDir = path.dirname(geminiHome);
  await execFileAsync(agyBin, ['conversations', 'compact', '--yes', ...sids], {
    env: { ...process.env, HOME: homeDir },
    timeout: Math.max(5_000, Number(timeoutMs) || AGY_COMPACT_TIMEOUT_MS),
    maxBuffer: 4 * 1024 * 1024,
  });
  return { ok: true };
}

function loadAgyCompactState(stateFile) {
  if (!stateFile) return {};
  try {
    const parsed = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function saveAgyCompactState(stateFile, stateObj) {
  if (!stateFile) return;
  try {
    fs.mkdirSync(path.dirname(stateFile), { recursive: true, mode: 0o700 });
    const pruned = {};
    for (const [dbPath, entry] of Object.entries(stateObj || {})) {
      if (entry && typeof entry === 'object' && fs.existsSync(dbPath)) {
        pruned[dbPath] = entry;
      }
    }
    const tmp = `${stateFile}.${process.pid}.${crypto.randomUUID().slice(0, 6)}.tmp`;
    fs.writeFileSync(tmp, `${JSON.stringify(pruned, null, 2)}\n`, { mode: 0o600 });
    fs.renameSync(tmp, stateFile);
  } catch {
    /* non-fatal state cache */
  }
}

function isZeroStepAgyDb(dbInfo, DatabaseSync, badMounts) {
  if (dbInfo.unsafe) return false;
  if (dbInfo.sidecars.length === 0) return true;
  let hasNonEmptyWal = false;
  for (const sp of dbInfo.sidecars) {
    if (!sp.endsWith('-wal')) continue;
    try {
      if (fs.lstatSync(sp).size > 0) hasNonEmptyWal = true;
    } catch {
      return false;
    }
  }
  if (hasNonEmptyWal) return false;
  if (!fs.existsSync(dbInfo.dbPath)) return true;
  if (!DatabaseSync || !isSafeLocalPath(dbInfo.dbPath, badMounts)) return false;
  let db = null;
  try {
    const immutableUri = `${pathToFileURL(path.resolve(dbInfo.dbPath)).href}?immutable=1`;
    db = new DatabaseSync(immutableUri, { readOnly: true, timeout: 1000 });
    const row = db.prepare('SELECT count(*) AS c FROM steps').get();
    return Number(row?.c) === 0;
  } catch {
    return false;
  } finally {
    try { db?.close(); } catch {}
  }
}

function inspectAgySession(brainDir, dbInfo, DatabaseSync, badMounts) {
  let files;
  try {
    files = walkLocalFiles(brainDir, badMounts, 6);
  } catch {
    return { kind: 'unreadable' };
  }
  const sysgenLogsDir = path.resolve(brainDir, '.system_generated', 'logs');
  const fullPath = path.join(sysgenLogsDir, 'transcript_full.jsonl');
  const fullGzPath = path.join(sysgenLogsDir, 'transcript_full.jsonl.gz');
  const compactPath = path.join(sysgenLogsDir, 'transcript.jsonl');
  let fullEntry = null;
  let fullGzEntry = null;
  let compactEntry = null;
  let otherFileCount = 0;
  for (const item of files) {
    const resolved = path.resolve(item.path);
    if (resolved === fullPath) fullEntry = item;
    else if (resolved === fullGzPath) fullGzEntry = item;
    else if (resolved === compactPath) compactEntry = item;
    else otherFileCount += 1;
  }
  const transcript = fullEntry || compactEntry || fullGzEntry;
  if (!transcript) {
    if (otherFileCount === 0 && isZeroStepAgyDb(dbInfo, DatabaseSync, badMounts)) return { kind: 'empty' };
    return { kind: 'fallback' };
  }
  const isGz = transcript === fullGzEntry;
  if (transcript.stat.size > (isGz ? 16 : 64) * 1024 * 1024) return { kind: 'unreadable' };
  let raw;
  try {
    raw = isGz
      ? zlib.gunzipSync(fs.readFileSync(transcript.path), { maxOutputLength: 64 * 1024 * 1024 }).toString('utf8')
      : fs.readFileSync(transcript.path, 'utf8');
  } catch {
    return { kind: 'unreadable' };
  }
  const dayMaxTsMap = new Map();
  let maxDialogueTs = -Infinity;
  for (const line of raw.split(/\r?\n/)) {
    if (!line.trim()) continue;
    let row;
    try {
      row = JSON.parse(line);
    } catch {
      return { kind: 'unreadable' };
    }
    if (!row || typeof row !== 'object') continue;
    if (row.status !== undefined && row.status !== null && row.status !== 'DONE') continue;
    const isDialogue = (row.type === 'USER_INPUT' && row.source === 'USER_EXPLICIT')
      || (row.type === 'PLANNER_RESPONSE' && row.source === 'MODEL');
    if (!isDialogue || typeof row.content !== 'string' || !row.content.trim()) continue;
    const ts = parseAnyTsSec(row.created_at, NaN);
    if (!Number.isFinite(ts)) return { kind: 'unreadable' };
    const day = shanghaiDayString(ts);
    dayMaxTsMap.set(day, Math.max(dayMaxTsMap.get(day) ?? -Infinity, ts));
    if (ts > maxDialogueTs) maxDialogueTs = ts;
  }
  if (dayMaxTsMap.size === 0) {
    if (otherFileCount === 0 && isZeroStepAgyDb(dbInfo, DatabaseSync, badMounts)) return { kind: 'empty' };
    return { kind: 'fallback' };
  }
  return {
    kind: 'dialogue',
    dayMaxTsMap,
    latestContentTsSec: Math.max(maxDialogueTs, transcript.stat.mtimeMs / 1000),
  };
}

function messageContentHasText(content) {
  if (typeof content === 'string') return Boolean(content.trim());
  if (!Array.isArray(content)) return false;
  return content.some((block) => block && typeof block === 'object' && block.type === 'text' && typeof block.text === 'string' && block.text.trim());
}

function inspectDshTranscript(sessDir, badMounts) {
  const candidates = [];
  let entries;
  try { entries = fs.readdirSync(sessDir, { withFileTypes: true }); } catch { return { kind: 'unreadable' }; }
  for (const ent of entries) {
    const m = /^session\.v(\d+)\.jsonl(\.zstd)?$/.exec(ent.name);
    if (!m || ent.isSymbolicLink() || !ent.isFile()) continue;
    candidates.push({ version: Number(m[1]), compressed: Boolean(m[2]), path: path.join(sessDir, ent.name) });
  }
  if (!candidates.length) return { kind: 'fallback' };
  candidates.sort((a, b) => (b.version - a.version) || (Number(b.compressed) - Number(a.compressed)));
  const best = candidates[0];
  if (best.compressed || !isSafeLocalPath(best.path, badMounts)) return { kind: 'fallback' };
  let st;
  let raw;
  try {
    st = fs.lstatSync(best.path);
    if (st.isSymbolicLink() || !st.isFile()) return { kind: 'unreadable' };
    if (st.size > 64 * 1024 * 1024) return { kind: 'unreadable' };
    raw = fs.readFileSync(best.path, 'utf8');
  } catch {
    return { kind: 'unreadable' };
  }
  const dayMaxTsMap = new Map();
  let maxDialogueTs = -Infinity;
  for (const line of raw.split(/\r?\n/)) {
    if (!line.trim()) continue;
    let row;
    try { row = JSON.parse(line); } catch { return { kind: 'unreadable' }; }
    if (!row || typeof row !== 'object' || !row.data || typeof row.data !== 'object') continue;
    const isDialogue = (row.type === 'user/message' && row.data?.source?.kind === 'user' && messageContentHasText(row.data.content))
      || (row.type === 'assistant/message' && row.data?.message?.role === 'assistant' && messageContentHasText(row.data.message.content));
    if (!isDialogue) continue;
    const ts = parseAnyTsSec(row.time, NaN);
    if (!Number.isFinite(ts)) return { kind: 'unreadable' };
    const day = shanghaiDayString(ts);
    dayMaxTsMap.set(day, Math.max(dayMaxTsMap.get(day) ?? -Infinity, ts));
    if (ts > maxDialogueTs) maxDialogueTs = ts;
  }
  if (dayMaxTsMap.size === 0) return { kind: 'fallback' };
  return { kind: 'dialogue', dayMaxTsMap, latestContentTsSec: Math.max(maxDialogueTs, st.mtimeMs / 1000) };
}

function parseAnyTsSec(value, fallbackSec) {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    return value > 1e11 ? value / 1000 : value;
  }
  if (typeof value === 'string' && value.trim()) {
    const num = Number(value.trim());
    if (Number.isFinite(num) && num > 0) return num > 1e11 ? num / 1000 : num;
    const ms = Date.parse(value.trim());
    if (Number.isFinite(ms) && ms > 0) return ms / 1000;
  }
  return fallbackSec;
}

export function truncateToolString(value, maxBytes = DEFAULT_MAX_TOOL_BYTES, headTail = DEFAULT_HEAD_TAIL_CHARS) {
  if (typeof value !== 'string') return { value, changed: false };
  const origBytes = Buffer.byteLength(value, 'utf8');
  if (origBytes <= maxBytes || value.length <= headTail * 2 + 128) {
    return { value, changed: false };
  }
  // Only treat as already-trimmed when the string itself is within a compact
  // trimmed size envelope; otherwise a multi-megabyte log that merely quoted
  // this marker text (e.g. source code, diff, or test output) would stay
  // immune to truncation forever.
  const maxTrimmedLen = Math.max(headTail * 2 + 256, 16_384);
  if (value.length <= maxTrimmedLen && (value.includes('[已无损归档瘦身 · 原长 ') || value.includes('[旧工具内容已裁剪 · 原长 '))) {
    return { value, changed: false };
  }
  const origKb = (origBytes / 1024).toFixed(1);
  const slimmed = `${value.slice(0, headTail)}\n...[旧工具内容已裁剪 · 原长 ${origKb} KB · 仅保留首尾，并非完整备份]...\n${value.slice(-headTail)}`;
  if (Buffer.byteLength(slimmed, 'utf8') >= origBytes) return { value, changed: false };
  return { value: slimmed, changed: true };
}

function scrubInlineImagesInText(value, maxImg = DEFAULT_MAX_INLINE_IMAGE_CHARS) {
  if (typeof value !== 'string' || value.length < maxImg || !value.includes('data:image/')) {
    return { value, changed: false };
  }
  let changed = false;
  const out = value.replace(DATA_IMAGE_RE, (match) => {
    changed = true;
    const kb = (match.length / 1024).toFixed(1);
    return `[历史内联图片已按保留策略移除 · 原大小 ${kb} KB]`;
  });
  return { value: out, changed };
}

function imgPlaceholder(btype, kb, isUserInput) {
  const text = `[历史内联图片已按保留策略移除 · 原大小 ${kb.toFixed(1)} KB]`;
  if (btype === 'input_image') return { type: 'input_text', text };
  return isUserInput ? { type: 'text', text, text_elements: [] } : { type: 'text', text };
}

function slimContentBlocks(blocks, { isTool, maxBytes, headTail, maxImg, isUserInput = false }) {
  if (!Array.isArray(blocks)) return { value: blocks, changed: false };
  let changed = false;
  const next = [];
  for (const block of blocks) {
    if (!block || typeof block !== 'object') {
      next.push(block);
      continue;
    }
    const btype = String(block.type || '');
    if (btype === 'image' || btype === 'input_image' || btype === 'image_url') {
      const raw = JSON.stringify(block);
      if (raw.length > maxImg) {
        next.push(imgPlaceholder(btype, Buffer.byteLength(raw, 'utf8') / 1024, isUserInput));
        changed = true;
        continue;
      }
    }
    let copy = { ...block };
    let replaced = false;
    for (const field of ['url', 'image_url', 'data']) {
      const val = copy[field];
      if (typeof val === 'string' && val.length > maxImg && (val.startsWith('data:image/') || btype === 'image' || btype === 'input_image')) {
        copy = imgPlaceholder(btype, Buffer.byteLength(val, 'utf8') / 1024, isUserInput);
        changed = true;
        replaced = true;
        break;
      }
    }
    if (!replaced && typeof copy.text === 'string') {
      if (isTool) {
        const t = truncateToolString(copy.text, maxBytes, headTail);
        if (t.changed) {
          copy.text = t.value;
          changed = true;
        }
      } else if (copy.text.includes('data:image/')) {
        const t = scrubInlineImagesInText(copy.text, maxImg);
        if (t.changed) {
          copy.text = t.value;
          changed = true;
        }
      }
    }
    next.push(copy);
  }
  return changed ? { value: next, changed: true } : { value: blocks, changed: false };
}

function slimNestedToolStruct(val, maxBytes, headTail, maxImg, depth = 0) {
  if (depth > 6) return { value: val, changed: false };
  if (typeof val === 'string') {
    let cur = val;
    let changed = false;
    if (cur.includes('data:image/') && cur.length >= maxImg) {
      const im = scrubInlineImagesInText(cur, maxImg);
      cur = im.value;
      changed = changed || im.changed;
    }
    const tr = truncateToolString(cur, maxBytes, headTail);
    cur = tr.value;
    changed = changed || tr.changed;
    return changed ? { value: cur, changed: true } : { value: val, changed: false };
  }
  if (Array.isArray(val)) {
    let changed = false;
    const out = val.map((el) => {
      const r = slimNestedToolStruct(el, maxBytes, headTail, maxImg, depth + 1);
      changed = changed || r.changed;
      return r.value;
    });
    return changed ? { value: out, changed: true } : { value: val, changed: false };
  }
  if (val && typeof val === 'object') {
    let changed = false;
    const out = {};
    for (const [k, v] of Object.entries(val)) {
      const r = slimNestedToolStruct(v, maxBytes, headTail, maxImg, depth + 1);
      out[k] = r.value;
      changed = changed || r.changed;
    }
    return changed ? { value: out, changed: true } : { value: val, changed: false };
  }
  return { value: val, changed: false };
}

export function slimTurnItemDict(item, {
  maxBytes = DEFAULT_MAX_TOOL_BYTES,
  headTail = DEFAULT_HEAD_TAIL_CHARS,
  maxImg = DEFAULT_MAX_INLINE_IMAGE_CHARS,
} = {}) {
  if (!item || typeof item !== 'object') return { item, changed: false };
  const rawType = String(item.type || '');
  const itype = rawType ? `${rawType[0].toLowerCase()}${rawType.slice(1)}` : '';
  let changed = false;
  const out = { ...item };

  if (itype === 'userMessage') {
    if (Array.isArray(out.content)) {
      const nc = slimContentBlocks(out.content, { isTool: false, maxBytes, headTail, maxImg, isUserInput: rawType === 'UserMessage' });
      if (nc.changed) { out.content = nc.value; changed = true; }
    }
    if (typeof out.text === 'string' && out.text.includes('data:image/')) {
      const nt = scrubInlineImagesInText(out.text, maxImg);
      if (nt.changed) { out.text = nt.value; changed = true; }
    }
    return changed ? { item: out, changed: true } : { item, changed: false };
  }

  if (['agentMessage', 'reasoning', 'plan', 'contextCompaction'].includes(itype)) {
    return { item, changed: false };
  }

  if (itype === 'fileChange') {
    for (const key of ['stdout', 'stderr', 'output', 'diff', 'patch']) {
      if (typeof out[key] === 'string') {
        const ns = truncateToolString(out[key], maxBytes, headTail);
        if (ns.changed) { out[key] = ns.value; changed = true; }
      }
    }
    if (Array.isArray(out.changes)) {
      let chChanged = false;
      const nextChanges = out.changes.map((ch) => {
        if (!ch || typeof ch !== 'object') return ch;
        const copy = { ...ch };
        let one = false;
        for (const dk of ['diff', 'patch', 'content', 'oldText', 'newText']) {
          if (typeof copy[dk] === 'string') {
            const ns = truncateToolString(copy[dk], maxBytes, headTail);
            if (ns.changed) { copy[dk] = ns.value; one = true; }
          }
        }
        if (one) chChanged = true;
        return one ? copy : ch;
      });
      if (chChanged) { out.changes = nextChanges; changed = true; }
    }
    return changed ? { item: out, changed: true } : { item, changed: false };
  }

  if (['commandExecution', 'mcpToolCall', 'dynamicToolCall', 'webSearch', 'collabAgentToolCall', 'extension', 'subAgentActivity'].includes(itype)) {
    for (const key of ['aggregatedOutput', 'aggregated_output', 'formattedOutput', 'formatted_output', 'output', 'stdout', 'stderr', 'text']) {
      if (typeof out[key] === 'string') {
        const ns = truncateToolString(out[key], maxBytes, headTail);
        if (ns.changed) { out[key] = ns.value; changed = true; }
      }
    }
    for (const key of ['arguments', 'input']) {
      const aval = out[key];
      if (typeof aval === 'string') {
        const na = slimNestedToolStruct(aval, maxBytes, headTail, maxImg);
        if (na.changed) { out[key] = na.value; changed = true; }
      } else if (aval && typeof aval === 'object') {
        const rawLen = Buffer.byteLength(JSON.stringify(aval), 'utf8');
        if (rawLen > maxBytes) {
          const na = slimNestedToolStruct(aval, maxBytes, headTail, maxImg);
          if (na.changed) { out[key] = na.value; changed = true; }
        }
      }
    }
    for (const key of ['result', 'response']) {
      const rval = out[key];
      if (typeof rval === 'string') {
        const ns = truncateToolString(rval, maxBytes, headTail);
        if (ns.changed) { out[key] = ns.value; changed = true; }
      } else if (rval && typeof rval === 'object') {
        const serialized = JSON.stringify(rval);
        if (Buffer.byteLength(serialized, 'utf8') > maxBytes) {
          if (!Array.isArray(rval) && Array.isArray(rval.content)) {
            const nc = slimContentBlocks(rval.content, { isTool: true, maxBytes, headTail, maxImg });
            if (nc.changed) { out[key] = { ...rval, content: nc.value }; changed = true; }
          } else {
            const ns = truncateToolString(serialized, maxBytes, headTail);
            if (ns.changed) { out[key] = { _slimmed: true, preview: ns.value }; changed = true; }
          }
        }
      }
    }
    if (Array.isArray(out.contentItems)) {
      const nc = slimContentBlocks(out.contentItems, { isTool: true, maxBytes, headTail, maxImg });
      if (nc.changed) { out.contentItems = nc.value; changed = true; }
    }
  }
  return changed ? { item: out, changed: true } : { item, changed: false };
}

function collectLocalImagePathsFromValue(val, pathHashes, assetNames, depth = 0) {
  if (!val || depth > 10) return;
  if (typeof val === 'string') {
    if (val.includes('/api/history-assets/')) {
      HISTORY_ASSET_URL_RE.lastIndex = 0;
      let m;
      while ((m = HISTORY_ASSET_URL_RE.exec(val)) !== null) assetNames.add(m[1]);
    }
    return;
  }
  if (Array.isArray(val)) {
    for (const el of val) collectLocalImagePathsFromValue(el, pathHashes, assetNames, depth + 1);
    return;
  }
  if (typeof val === 'object') {
    if (val.type === 'localImage' && typeof val.path === 'string' && val.path) {
      pathHashes.add(crypto.createHash('sha256').update(val.path).digest('hex'));
    }
    for (const v of Object.values(val)) {
      if (v && (typeof v === 'object' || (typeof v === 'string' && v.includes('/api/history-assets/')))) {
        collectLocalImagePathsFromValue(v, pathHashes, assetNames, depth + 1);
      }
    }
  }
}

async function collectRegisteredAssetReferences({ allStateDirs, cHomes, badMounts, externalBridge, stats }) {
  const pathHashes = new Set();
  const assetNames = new Set();
  const deadline = Date.now() + 120_000;
  let totalBytesRead = 0;
  const maxTotalBytes = 512 * 1024 * 1024;
  let complete = true;

  const scanJsonFile = (fp, maxBytes = 128 * 1024 * 1024) => {
    if (Date.now() > deadline || totalBytesRead > maxTotalBytes) { complete = false; return; }
    const st = fs.lstatSync(fp);
    if (st.isSymbolicLink() || !st.isFile() || st.size > maxBytes) { complete = false; return; }
    totalBytesRead += st.size;
    const raw = fs.readFileSync(fp, 'utf8');
    if (raw.includes('/api/history-assets/')) {
      HISTORY_ASSET_URL_RE.lastIndex = 0;
      let m;
      while ((m = HISTORY_ASSET_URL_RE.exec(raw)) !== null) assetNames.add(m[1]);
    }
    if (raw.includes('localImage')) {
      collectLocalImagePathsFromValue(JSON.parse(raw), pathHashes, assetNames);
    }
  };

  for (const sdir of allStateDirs) {
    if (!complete) break;
    const extDir = path.join(sdir, 'external-turns');
    if (isSafeLocalPath(extDir, badMounts) && fs.existsSync(extDir)) {
      try {
        for (const ent of fs.readdirSync(extDir, { withFileTypes: true })) {
          if (!ent.name.endsWith('.json')) continue;
          if (!ent.isFile() || ent.isSymbolicLink()) { complete = false; break; }
          scanJsonFile(path.join(extDir, ent.name));
          if (!complete) break;
        }
      } catch (error) {
        complete = false;
        stats.warnings.push(`asset_ref_scan:ledger:${error.code || error.message}`);
      }
    }

    const coldFile = path.join(sdir, 'cold-turns.sqlite');
    if (complete && isSafeLocalPath(coldFile, badMounts) && fs.existsSync(coldFile)) {
      const shared = externalBridge?.getColdArchive?.(sdir) || null;
      const store = shared || new ColdTurnArchive(sdir);
      try {
        const res = store.collectAllAssetRefs({ pathHashes, assetNames });
        if (!res.complete) complete = false;
      } catch (error) {
        complete = false;
        stats.warnings.push(`asset_ref_scan:cold:${error.code || error.message}`);
      } finally {
        if (!shared) store.close();
      }
    }

    const subDir = path.join(sdir, 'submitted-inputs');
    if (complete && isSafeLocalPath(subDir, badMounts) && fs.existsSync(subDir)) {
      try {
        for (const { path: fp } of walkLocalFiles(subDir, badMounts, 3)) {
          if (!fp.endsWith('.json')) continue;
          scanJsonFile(fp, 32 * 1024 * 1024);
          if (!complete) break;
        }
      } catch (error) {
        complete = false;
        stats.warnings.push(`asset_ref_scan:submitted:${error.code || error.message}`);
      }
    }
  }

  for (const ch of cHomes) {
    if (!complete) break;
    for (const sub of ['sessions', 'archived_sessions']) {
      if (!complete) break;
      const root = path.join(ch, sub);
      if (!isSafeLocalPath(root, badMounts) || !fs.existsSync(root)) continue;
      try {
        for (const { path: fp } of walkLocalFiles(root, badMounts, 6)) {
          if (!fp.endsWith('.jsonl')) continue;
          if (Date.now() > deadline) { complete = false; break; }
          // Stream line-by-line: native rollouts can exceed hundreds of MiB.
          const rl = readline.createInterface({ input: fs.createReadStream(fp, { encoding: 'utf8' }), crlfDelay: Infinity });
          try {
            for await (const line of rl) {
              if (Date.now() > deadline) { complete = false; break; }
              const hasUrl = line.includes('/api/history-assets/');
              const hasLocal = line.includes('localImage');
              if (!hasUrl && !hasLocal) continue;
              if (hasUrl) {
                HISTORY_ASSET_URL_RE.lastIndex = 0;
                let m;
                while ((m = HISTORY_ASSET_URL_RE.exec(line)) !== null) assetNames.add(m[1]);
              }
              if (hasLocal) collectLocalImagePathsFromValue(JSON.parse(line), pathHashes, assetNames);
            }
          } finally {
            rl.close();
          }
          if (!complete) break;
        }
      } catch (error) {
        complete = false;
        stats.warnings.push(`asset_ref_scan:codex:${error.code || error.message}`);
      }
    }
  }

  return { complete, pathHashes, assetNames };
}

/**
 * Scorched-earth artifact purge for manual `thread/delete` and expiring sandbox threads:
 * cleans Codex shell_snapshots, thread_history_1.sqlite rows, tracked `.cweb-uploads/`
 * attachments + local registered images, submitted-input receipts, and `.sandbox/sandbox-*` dirs.
 */
export async function purgeThreadArtifacts({
  threadId,
  extraThreadIds = [],
  cwd = '',
  sandboxDir = null,
  attachmentPaths = [],
  codexHomes = [],
  historyAssetsStore = null,
  submittedInputsStore = null,
  conversationsStore = null,
} = {}) {
  const tid = String(threadId || '').trim();
  const targetThreadIds = [...new Set([tid, ...(Array.isArray(extraThreadIds) ? extraThreadIds : [])].map((v) => String(v || '').trim()).filter(Boolean))];
  const report = {
    errors: [],
    shellSnapshotsRemoved: 0,
    sqliteRowsDeleted: false,
    attachmentsRemoved: 0,
    historyRefsRemoved: 0,
    submittedInputsCleared: false,
    sandboxDirRemoved: false,
  };
  if (!tid) return report;
  const failed = error => { if (error?.code !== 'ENOENT') report.errors.push(error?.message || String(error)); };

  const badMounts = loadForbiddenMounts();

  for (const chome of [...new Set((codexHomes || []).filter(Boolean).map((p) => path.resolve(String(p))))]) {
    const snapsDir = path.join(chome, 'shell_snapshots');
    if (isSafeLocalPath(snapsDir, badMounts)) {
      try {
        const st = fs.lstatSync(snapsDir);
        if (!st.isSymbolicLink() && st.isDirectory()) {
          for (const ent of fs.readdirSync(snapsDir, { withFileTypes: true })) {
            if (!targetThreadIds.some((id) => ent.name === id || ent.name.startsWith(id + '.'))) continue;
            const fp = path.join(snapsDir, ent.name);
            try {
              const fst = fs.lstatSync(fp);
              if (!fst.isSymbolicLink() && fst.isFile() && fst.dev === st.dev) {
                fs.rmSync(fp, { force: true });
                report.shellSnapshotsRemoved += 1;
              }
            } catch (error) { failed(error); }
          }
        }
      } catch (error) { failed(error); }
    }

    // Official thread/delete owns native history indexes; never edit its SQLite schema.

  }

  for (const rawAtt of [...new Set((attachmentPaths || []).filter((p) => typeof p === 'string' && path.isAbsolute(p)))]) {
    const fp = path.resolve(rawAtt);
    const batchDir = path.dirname(fp);
    const uploadsRoot = path.dirname(batchDir);
    if (
      path.basename(uploadsRoot) === '.cweb-uploads'
      && /^upload-[A-Za-z0-9_-]+$/.test(path.basename(batchDir))
      && isSafeLocalPath(fp, badMounts)
    ) {
      try {
        const fst = fs.lstatSync(fp);
        if (!fst.isSymbolicLink() && fst.isFile()) {
          fs.rmSync(fp, { force: true });
          report.attachmentsRemoved += 1;
        }
      } catch (error) { failed(error); }
      try {
        if (isSafeLocalPath(batchDir, badMounts) && fs.readdirSync(batchDir).length === 0) {
          fs.rmdirSync(batchDir);
        }
        if (isSafeLocalPath(uploadsRoot, badMounts) && fs.readdirSync(uploadsRoot).length === 0) {
          fs.rmdirSync(uploadsRoot);
        }
      } catch (error) { failed(error); }
    }
    if (historyAssetsStore && typeof historyAssetsStore.removeLocalImage === 'function') {
      try {
        if (await historyAssetsStore.removeLocalImage(fp)) report.historyRefsRemoved += 1;
      } catch (error) { failed(error); }
    }
  }

  if (submittedInputsStore && typeof submittedInputsStore.exclusive === 'function') {
    for (const id of targetThreadIds) {
      try {
        await submittedInputsStore.exclusive(id, () => submittedInputsStore.write(id, []));
        report.submittedInputsCleared = true;
      } catch (error) { failed(error); }
    }
  }

  if (sandboxDir && conversationsStore && typeof conversationsStore.removeSandboxDirectory === 'function') {
    try {
      report.sandboxDirRemoved = await conversationsStore.removeSandboxDirectory(sandboxDir);
      if (!report.sandboxDirRemoved) throw new Error('Sandbox directory could not be safely removed');
    } catch (error) { failed(error); }
  } else if (sandboxDir && cwd && path.basename(path.dirname(path.resolve(sandboxDir))) === '.sandbox' && /^sandbox-[A-Za-z0-9_-]+$/.test(path.basename(sandboxDir))) {
    try {
      if (isSafeLocalPath(sandboxDir, badMounts)) {
        await removeOwnedLocalTree(sandboxDir);
        report.sandboxDirRemoved = true;
      }
    } catch (error) { failed(error); }
  }

  if (report.errors.length) throw Object.assign(new Error('会话已停止，但部分文件清理失败，将保留清理记录以便重试。'), { code: 'SANDBOX_CLEANUP_INCOMPLETE', status: 503, report });
  return report;
}

/**
 * Online-safe Codex Web lifecycle maintenance: replaces the external `cweb-lifecycle-gc.py`
 * plugin inside Auto-Cleaner, safely reclaiming caches, `logs_2.sqlite` rows, gated orphan
 * engine sessions, and aged oversized external-turn tool outputs without taking services offline.
 */
export async function runCodexWebLifecycleMaintenance({
  stateDir,
  additionalStateDirs = [],
  codexHomes = [],
  codexLogDirs = [],
  geminiHomes = [],
  dshHomes = [],
  externalBridge = null,
  codexClient = null,
  neutralThreadStore = null,
  historyAssetsStore = null,
  submittedInputsStore = null,
  summaryStatePath = '/var/lib/memorybridge/daily-summary/state.json',
  forbiddenMounts = null,
  referenceGraphComplete = true,
  homeReferenceScopes = null,
  referencesOnly = false,
  referenceScanOptions = {},
  nowMs = Date.now(),
  dryRun = false,
  retentionDays = DEFAULT_RETENTION_DAYS,
  orphanRetentionDays = DEFAULT_ORPHAN_RETENTION_DAYS,
  compactedRetentionDays = DEFAULT_COMPACTED_RETENTION_DAYS,
  codexCacheDays = CODEX_CACHE_DAYS,
  keepRecentTurns = DEFAULT_KEEP_RECENT_TURNS,
  dormantDays = DEFAULT_DORMANT_DAYS,
  dormantKeepTurns = DEFAULT_DORMANT_KEEP_TURNS,
  maxToolBytes = DEFAULT_MAX_TOOL_BYTES,
  headTailChars = DEFAULT_HEAD_TAIL_CHARS,
  maxImgChars = DEFAULT_MAX_INLINE_IMAGE_CHARS,
  tierExternalLedgers = true,
  tierLedgerMinBytes = DEFAULT_COLD_TIER_MIN_BYTES,
  tierLedgerKeepHot = DEFAULT_COLD_TIER_KEEP_HOT,
  tierLedgerMinTurns = DEFAULT_COLD_TIER_MIN_TURNS,
  agyScratchDays = AGY_SCRATCH_DAYS,
  agySyslogRetentionDays = AGY_SYSLOG_RETENTION_DAYS,
  agyChunkRetentionDays = AGY_CHUNK_RETENTION_DAYS,
  agyChunkKeepRecent = AGY_CHUNK_KEEP_RECENT,
  agyLogMediaRetentionDays = AGY_LOG_MEDIA_RETENTION_DAYS,
  agyFullLogCompressBytes = AGY_FULL_LOG_COMPRESS_BYTES,
  agyFullLogCompressDays = AGY_FULL_LOG_COMPRESS_DAYS,
  agyFullLogGzRetentionDays = AGY_FULL_LOG_GZ_RETENTION_DAYS,
  agyDbWalCheckpointBytes = AGY_DB_WAL_CHECKPOINT_BYTES,
  agyBin = null,
  agyCompactEnabled = true,
  agyCompactMinBytes = AGY_COMPACT_MIN_BYTES,
  agyCompactIdleMins = AGY_COMPACT_IDLE_MINS,
  agyCompactMaxPerRun = AGY_COMPACT_MAX_PER_RUN,
  agyPrecompactBackupDays = AGY_PRECOMPACT_BACKUP_DAYS,
  agyCompactRunner = null,
  pruneRegisteredAssets = true,
  registeredAssetOrphanDays = DEFAULT_REGISTERED_ASSET_ORPHAN_DAYS,
  archivedSessionRetentionDays = 0,
  maxArchivedDeletesPerRun = DEFAULT_ARCHIVED_SESSION_MAX_DELETES,
  orphanUngatedFallbackDays = 0,
} = {}) {
  const nowSec = nowMs / 1000;
  const badMounts = forbiddenMounts !== null ? forbiddenMounts : loadForbiddenMounts();
  const gate = summaryStatePath === null
    ? new SummaryGate({ enabled: true, maxCompletedDay: '9999-12-31' })
    : SummaryGate.load(summaryStatePath);

  const stats = {
    schema: 1,
    mode: dryRun ? 'dry-run' : 'apply',
    phase: referencesOnly ? 'references' : 'full',
    finishedAt: nowMs,
    summaryGateEnabled: gate.enabled,
    referenceGraphComplete: Boolean(referenceGraphComplete),
    scopesScanned: 0,
    referenceScanPending: false,
    referenceBytesRead: 0,
    referenceCacheHits: 0,
    referenceScopes: [],
    ephemeralRemoved: 0,
    ephemeralBytesSaved: 0,
    historyCacheRemoved: 0,
    historyCacheBytesSaved: 0,
    sqliteLogsDeleted: 0,
    sqliteBytesSaved: 0,
    codexHistoryCompacted: 0,
    ledgerFilesScanned: 0,
    ledgerFilesSlimmed: 0,
    ledgerBytesSaved: 0,
    ledgerFilesTiered: 0,
    coldTurnsArchived: 0,
    ledgerTierBytesSaved: 0,
    agyScratchRemoved: 0,
    agyScratchProtected: 0,
    agyScratchBytesSaved: 0,
    agyChunksRemoved: 0,
    agyChunksBytesSaved: 0,
    agyLogsCompressed: 0,
    agyLogsBytesSaved: 0,
    agyDbCheckpointed: 0,
    agyDbBytesSaved: 0,
    agyConversationsCompacted: 0,
    agyCompactBytesSaved: 0,
    agyPrecompactBackupsRemoved: 0,
    agyPrecompactBackupBytesSaved: 0,
    agyMcpCacheRemoved: 0,
    agyMcpCacheBytesSaved: 0,
    orphanRegisteredAssetsRemoved: 0,
    orphanRegisteredAssetsBytesSaved: 0,
    orphanColdTurnsRemoved: 0,
    orphanColdTurnsBytesSaved: 0,
    expiredArchivedThreadsRemoved: 0,
    expiredArchivedNeutralThreadsRemoved: 0,
    orphanUngatedFallbackUsed: false,
    orphanBrainRemoved: 0,
    orphanBrainBytesSaved: 0,
    orphanDshRemoved: 0,
    orphanDshBytesSaved: 0,
    skippedActive: 0,
    skippedUnsummarized: 0,
    deferred: [],
    warnings: [],
  };

  const normList = (arr) => [...new Set((arr || []).filter(Boolean).map((p) => path.resolve(String(p))))]
    .filter((p) => isSafeLocalPath(p, badMounts));

  const resolvedState = stateDir ? path.resolve(String(stateDir)) : '';
  const rawStateDirs = [...new Set([resolvedState, ...(additionalStateDirs || [])].filter(Boolean).map((p) => path.resolve(String(p))))];
  const allStateDirs = [];
  for (const sdir of rawStateDirs) {
    if (isSafeLocalPath(sdir, badMounts)) {
      allStateDirs.push(sdir);
    } else {
      stats.referenceGraphComplete = false;
    }
  }
  stats.scopesScanned = allStateDirs.length;
  const cHomes = normList(codexHomes);
  const derivedColLogDirs = [];
  for (const ch of cHomes) {
    if (path.basename(ch) === '.codex' && path.basename(path.dirname(ch)) === 'home') {
      derivedColLogDirs.push(path.join(path.dirname(path.dirname(ch)), 'logs'));
    }
  }
  const cLogDirs = normList([...(codexLogDirs || []), ...derivedColLogDirs]);
  const gHomes = normList(geminiHomes);
  const dHomes = normList(dshHomes);

  const runningAgySids = new Set();
  const activeAgySids = new Set();
  const activeDshSids = new Set();
  const activeThreadIds = new Set();
  if (externalBridge?.activeRuns instanceof Map) {
    for (const run of externalBridge.activeRuns.values()) {
      if (run?.threadId) activeThreadIds.add(String(run.threadId));
      if (run?.sessionId) {
        if (run.engine === 'agy') {
          runningAgySids.add(String(run.sessionId));
          activeAgySids.add(String(run.sessionId));
        } else if (run.engine === 'dsh') activeDshSids.add(String(run.sessionId));
      }
    }
  }
  if (externalBridge?.agyAcpPool?.entries instanceof Map) {
    for (const entry of externalBridge.agyAcpPool.entries.values()) {
      if (entry?.agySessionId) activeAgySids.add(String(entry.agySessionId));
    }
  }

  const DatabaseSync = await getDatabaseSync();
  // Both the per-file pass and whole-session orphan GC must respect pins.
  // Count each protected root once without logging private paths.
  const protectedScratch = new Set();
  function markScratch(dir) {
    protectedScratch.add(dir);
    stats.agyScratchProtected = protectedScratch.size;
    return true;
  }
  function protectScratch(dir, entries) {
    return entries.some(entry => AGY_SCRATCH_MARKERS.has(entry.name)) && markScratch(dir);
  }
  function nowPinned(root, parent) {
    // The caller already rechecked every ancestor. Never follow a marker
    // symlink or stat a nested mount, even when it appeared mid-pass.
    const stop = path.resolve(root);
    for (let dir = parent; dir === stop || dir.startsWith(stop + path.sep); dir = path.dirname(dir)) {
      for (const name of AGY_SCRATCH_MARKERS) {
        const marker = path.join(dir, name);
        if (badMounts?.mountPoints?.includes(marker) || fs.lstatSync(marker, { throwIfNoEntry: false })) return markScratch(dir);
      }
    }
    return false;
  }

  if (!referencesOnly) {
  // Phase 1: Safe online disposable caches, scratch, cold-turn tiering & AGY governance
  const extImgCutoff = nowSec - EPHEMERAL_DAYS * DAY_SEC;
  const histCacheCutoff = nowSec - EPHEMERAL_DAYS * DAY_SEC;
  for (const sdir of allStateDirs) {
    const curLedgerDir = path.join(sdir, 'external-turns');
    if (isSafeLocalPath(curLedgerDir, badMounts) && fs.existsSync(curLedgerDir)) {
      const sharedCold = externalBridge?.getColdArchive?.(sdir) || null;
      let ownedCold = null;
      try {
        for (const ent of fs.readdirSync(curLedgerDir, { withFileTypes: true })) {
          if (STALE_LEDGER_TMP_RE.test(ent.name)) {
            const fp = path.join(curLedgerDir, ent.name);
            if (!isSafeLocalPath(fp, badMounts)) continue;
            const st = fs.lstatSync(fp);
            if (!st.isFile() || st.isSymbolicLink() || st.nlink !== 1 || nowSec - st.mtimeMs / 1000 <= 3600) continue;
            if (!dryRun) fs.rmSync(fp, { force: true });
            stats.ephemeralRemoved += 1;
            stats.ephemeralBytesSaved += st.size;
            continue;
          }
          if (!tierExternalLedgers || !ent.name.endsWith('.json') || !ent.isFile() || ent.isSymbolicLink()) continue;
          const tid = ent.name.slice(0, -5);
          if (!tid || activeThreadIds.has(tid)) continue;
          const fp = path.join(curLedgerDir, ent.name);
          if (!isSafeLocalPath(fp, badMounts)) continue;
          let st;
          try { st = fs.lstatSync(fp); } catch { continue; }
          if (!st.isFile() || st.isSymbolicLink() || st.nlink !== 1 || st.size < tierLedgerMinBytes) continue;
          try {
            const archive = dryRun ? null : (sharedCold || (ownedCold ||= new ColdTurnArchive(sdir)));
            const res = tierLedgerFile({
              ledgerFile: fp,
              stateDir: sdir,
              threadId: tid,
              keepHotTurns: tierLedgerKeepHot,
              minBytes: tierLedgerMinBytes,
              minTurns: tierLedgerMinTurns,
              dryRun,
              archive,
            });
            if (res.tiered) {
              if (!dryRun) externalBridge?.ledgerDocuments?.invalidate?.(fp);
              stats.ledgerFilesTiered += 1;
              stats.coldTurnsArchived += res.turnsArchived;
              stats.ledgerTierBytesSaved += res.bytesSaved;
            }
          } catch (error) {
            stats.warnings.push(`ledger_tier:${ent.name}:${error.code || error.message}`);
          }
        }
      } catch (error) { if (error.code !== 'ENOENT') stats.warnings.push(`cleanup:${error.code || error.message}`); }
      finally {
        // Shrink the WAL the tiering transaction grew (PASSIVE auto-checkpoints never truncate it).
        if (stats.ledgerFilesTiered > 0 && !dryRun) {
          try { (sharedCold || ownedCold)?.checkpoint(); } catch { /* ignore */ }
        }
        if (ownedCold) ownedCold.close();
      }
    }

    for (const { path: fp, stat: st } of walkLocalFiles(path.join(sdir, 'external-images'), badMounts, 1)) {
      if (st.nlink !== 1 || st.mtimeMs / 1000 >= extImgCutoff) continue;
      if (!dryRun) fs.rmSync(fp, { force: true });
      stats.ephemeralRemoved += 1;
      stats.ephemeralBytesSaved += st.size;
    }

    const histAssetsRoot = path.join(sdir, 'history-assets');
    for (const { path: fp, stat: st } of walkLocalFiles(histAssetsRoot, badMounts, 1)) {
      const parentName = path.basename(path.dirname(fp));
      if (!/^[a-f0-9]{24}$/.test(parentName)) continue;
      if (!/^[a-f0-9]{64}\.(png|jpeg|webp|gif|bmp)$/.test(path.basename(fp))) continue;
      if (st.nlink !== 1 || st.mtimeMs / 1000 >= histCacheCutoff) continue;
      if (!dryRun) fs.rmSync(fp, { force: true });
      stats.historyCacheRemoved += 1;
      stats.historyCacheBytesSaved += st.size;
    }

    const runtimeStderr = path.join(sdir, 'runtime.stderr.log');
    if (isSafeLocalPath(runtimeStderr, badMounts)) {
      try {
        const st = fs.lstatSync(runtimeStderr);
        if (st.isFile() && !st.isSymbolicLink() && st.nlink === 1
          && st.size > STATE_STDERR_LOG_MAX_BYTES
          && (nowSec - st.mtimeMs / 1000) >= STATE_STDERR_LOG_IDLE_HOURS * 3600) {
          if (!dryRun) fs.truncateSync(runtimeStderr, 0);
          stats.ephemeralRemoved += 1;
          stats.ephemeralBytesSaved += st.size;
        }
      } catch (error) {
        if (error.code !== 'ENOENT') stats.warnings.push(`runtime_stderr:${error.code || error.message}`);
      }
    }
  }

  const agyCliLogCutoff = nowSec - AGY_CLI_LOG_DAYS * DAY_SEC;
  const agyCrashCutoff = nowSec - AGY_CRASH_DAYS * DAY_SEC;
  const agyStaleTmpCutoff = nowSec - AGY_STALE_TMP_HOURS * 3600;
  const sysgenCutoff = nowSec - AGY_ONLINE_SYSLOG_DAYS * DAY_SEC;
  const sysgenExpireCutoff = agySyslogRetentionDays > 0
    ? nowSec - Math.max(AGY_ONLINE_SYSLOG_DAYS + 1, Number(agySyslogRetentionDays) || AGY_SYSLOG_RETENTION_DAYS) * DAY_SEC
    : -Infinity;
  const agyScratchCutoff = nowSec - Math.max(1, agyScratchDays) * DAY_SEC;
  const agyChunkCutoff = agyChunkRetentionDays > 0
    ? nowSec - Math.max(1, Number(agyChunkRetentionDays) || AGY_CHUNK_RETENTION_DAYS) * DAY_SEC
    : -Infinity;
  const agyChunkKeep = Math.max(1, Math.trunc(Number(agyChunkKeepRecent) || AGY_CHUNK_KEEP_RECENT));
  const agyLogMediaCutoff = agyLogMediaRetentionDays > 0
    ? nowSec - Math.max(1, Number(agyLogMediaRetentionDays) || AGY_LOG_MEDIA_RETENTION_DAYS) * DAY_SEC
    : -Infinity;
  const agyFullLogCompressCutoff = nowSec - Math.max(1, agyFullLogCompressDays) * DAY_SEC;
  const agyFullLogGzRetentionCutoff = nowSec - Math.max(1, agyFullLogGzRetentionDays) * DAY_SEC;
  for (const gh of gHomes) {
    const agyBase = path.join(gh, 'antigravity-cli');
    for (const { path: lf, stat: st } of walkLocalFiles(path.join(agyBase, 'log'), badMounts, 0)) {
      if (!lf.endsWith('.log') || st.nlink !== 1 || st.mtimeMs / 1000 >= agyCliLogCutoff) continue;
      if (!dryRun) fs.rmSync(lf, { force: true });
      stats.ephemeralRemoved += 1;
      stats.ephemeralBytesSaved += st.size;
    }
    const agyCrashRoot = path.join(agyBase, 'crashes');
    for (const { path: cf, stat: st } of walkLocalFiles(agyCrashRoot, badMounts, 2)) {
      if (st.nlink !== 1 || st.mtimeMs / 1000 >= agyCrashCutoff) continue;
      if (!dryRun) {
        const pdir = path.dirname(cf);
        let pst = null;
        try { pst = fs.lstatSync(pdir); } catch {}
        fs.rmSync(cf, { force: true });
        if (pst) { try { fs.utimesSync(pdir, pst.atime, pst.mtime); } catch {} }
      }
      stats.ephemeralRemoved += 1;
      stats.ephemeralBytesSaved += st.size;
    }
    if (!dryRun) pruneEmptyAgedDirs(agyCrashRoot, agyCrashCutoff, badMounts);
    for (const { path: tf, stat: st } of walkLocalFiles(agyBase, badMounts, 0)) {
      if (!/\.pb\.[A-Za-z0-9._-]+\.tmp$/.test(path.basename(tf)) || st.nlink !== 1 || st.mtimeMs / 1000 >= agyStaleTmpCutoff) continue;
      if (!dryRun) fs.rmSync(tf, { force: true });
      stats.ephemeralRemoved += 1;
      stats.ephemeralBytesSaved += st.size;
    }
    const agyMcpRoot = path.join(agyBase, 'mcp');
    const agyMcpCacheCutoff = nowSec - (24 * 3600);
    if (isSafeLocalPath(agyMcpRoot, badMounts)) {
      try {
        for (const ent of fs.readdirSync(agyMcpRoot, { withFileTypes: true })) {
          if (!ent.isDirectory() || ent.isSymbolicLink()) continue;
          if (!/^cweb_chatgpt_[0-9a-f]{6,}$/i.test(ent.name)) continue;
          const child = path.join(agyMcpRoot, ent.name);
          if (!isSafeLocalPath(child, badMounts)) continue;
          const ds = dirStats(child, badMounts);
          if (!ds || !Number.isFinite(ds.newestMtimeSec) || ds.newestMtimeSec >= agyMcpCacheCutoff) continue;
          if (!dryRun) fs.rmSync(child, { recursive: true, force: true });
          stats.agyMcpCacheRemoved += 1;
          stats.agyMcpCacheBytesSaved += ds.totalBytes;
          stats.ephemeralRemoved += 1;
          stats.ephemeralBytesSaved += ds.totalBytes;
        }
      } catch { /* ignore unreadable mcp cache dir */ }
    }

    const brainRoot = path.join(agyBase, 'brain');
    if (isSafeLocalPath(brainRoot, badMounts)) {
      try {
        for (const ent of fs.readdirSync(brainRoot, { withFileTypes: true })) {
          if (!ent.isDirectory() || ent.isSymbolicLink()) continue;
          const sid = ent.name;
          const brainDir = path.join(brainRoot, sid);
          if (!runningAgySids.has(sid)) {
            const brainSt = fs.lstatSync(brainDir);
            const sysgen = path.join(brainDir, '.system_generated');
            if (isSafeLocalPath(sysgen, badMounts) && fs.existsSync(sysgen)) {
              const sysgenSt = fs.lstatSync(sysgen);
              let sysgenChanged = false;
              for (const sub of ['tasks', 'steps']) {
                const subRoot = path.join(sysgen, sub);
                if (!isSafeLocalPath(subRoot, badMounts) || !fs.existsSync(subRoot)) continue;
                const subRootSt = fs.lstatSync(subRoot);
                let subChanged = false;
                for (const { path: lf, stat: st } of walkLocalFiles(subRoot, badMounts, 2)) {
                  if (!(sub === 'tasks' ? lf.endsWith('.log') : path.basename(lf) === 'output.txt')) continue;
                  if (st.nlink !== 1) continue;
                  const fileMtimeSec = st.mtimeMs / 1000;
                  if (fileMtimeSec < sysgenExpireCutoff) {
                    stats.ephemeralRemoved += 1;
                    stats.ephemeralBytesSaved += st.size;
                    if (!dryRun) {
                      const parentDir = path.dirname(lf);
                      fs.rmSync(lf, { force: true });
                      if (sub === 'steps' && parentDir !== subRoot) {
                        try {
                          if (fs.readdirSync(parentDir).length === 0) fs.rmdirSync(parentDir);
                        } catch {}
                      }
                      subChanged = true;
                      sysgenChanged = true;
                    }
                    continue;
                  }
                  if (st.size <= AGY_SYSLOG_MAX_BYTES || fileMtimeSec >= sysgenCutoff) continue;
                  let tr;
                  if (st.size > 32 * 1024 * 1024) {
                    // Bounded O(1)-RAM head/tail slice for >32 MiB idle task logs so they never defer forever
                    const sliceBytes = AGY_SYSLOG_HEAD_TAIL_CHARS * 4;
                    const headBuf = Buffer.alloc(Math.min(sliceBytes, st.size));
                    const tailLen = Math.min(sliceBytes, st.size);
                    const tailBuf = Buffer.alloc(tailLen);
                    const fd = fs.openSync(lf, 'r');
                    try {
                      fs.readSync(fd, headBuf, 0, headBuf.length, 0);
                      fs.readSync(fd, tailBuf, 0, tailLen, Math.max(0, st.size - tailLen));
                    } finally {
                      fs.closeSync(fd);
                    }
                    const headStr = headBuf.toString('utf8').replace(/\uFFFD+$/g, '').slice(0, AGY_SYSLOG_HEAD_TAIL_CHARS);
                    const tailStr = tailBuf.toString('utf8').replace(/^\uFFFD+/g, '').slice(-AGY_SYSLOG_HEAD_TAIL_CHARS);
                    const origKb = (st.size / 1024).toFixed(1);
                    tr = {
                      value: `${headStr}\n...[旧工具内容已裁剪 · 原长 ${origKb} KB · 仅保留首尾，并非完整备份]...\n${tailStr}`,
                      changed: true,
                    };
                  } else {
                    const raw = fs.readFileSync(lf, 'utf8');
                    tr = truncateToolString(raw, AGY_SYSLOG_MAX_BYTES, AGY_SYSLOG_HEAD_TAIL_CHARS);
                  }
                  if (!tr.changed) continue;
                  const nb = Buffer.from(`${tr.value}\n`, 'utf8');
                  const saved = st.size - nb.length;
                  if (saved <= 0) continue;
                  stats.ephemeralRemoved += 1;
                  stats.ephemeralBytesSaved += saved;
                  if (!dryRun) {
                    const parentDir = path.dirname(lf);
                    const parentSt = fs.lstatSync(parentDir);
                    const tmp = path.join(parentDir, `.${path.basename(lf)}.${process.pid}.gc.tmp`);
                    fs.writeFileSync(tmp, nb, { mode: st.mode & 0o777 });
                    fs.utimesSync(tmp, st.atime, st.mtime);
                    fs.renameSync(tmp, lf);
                    try { fs.utimesSync(parentDir, parentSt.atime, parentSt.mtime); } catch {}
                    subChanged = true;
                    sysgenChanged = true;
                  }
                }
                if (subChanged) {
                  try { fs.utimesSync(subRoot, subRootSt.atime, subRootSt.mtime); } catch {}
                }
              }

              // Prune closed historical shadow transcript chunks (>7d, keeping newest N chunks)
              // only when sibling monolithic transcript.jsonl exists.
              const logsDir = path.join(sysgen, 'logs');
              if (isSafeLocalPath(logsDir, badMounts) && fs.existsSync(logsDir)) {
                const logsSt = fs.lstatSync(logsDir);
                let logsChanged = false;
                const chunksRoot = path.join(logsDir, 'chunks');
                if (agyChunkCutoff > 0 && fs.existsSync(path.join(logsDir, 'transcript.jsonl')) && isSafeLocalPath(chunksRoot, badMounts) && fs.existsSync(chunksRoot)) {
                  const chunksRootSt = fs.lstatSync(chunksRoot);
                  let chunksRootChanged = false;
                  for (const chunkSub of ['transcript', 'transcript_full']) {
                    const cdir = path.join(chunksRoot, chunkSub);
                    if (!isSafeLocalPath(cdir, badMounts) || !fs.existsSync(cdir)) continue;
                    const cdirSt = fs.lstatSync(cdir);
                    let cdirChanged = false;
                    const numbered = [];
                    for (const cent of fs.readdirSync(cdir, { withFileTypes: true })) {
                      if (!cent.isFile() || cent.isSymbolicLink() || !/^\d+\.jsonl$/.test(cent.name)) continue;
                      const fp = path.join(cdir, cent.name);
                      if (!isSafeLocalPath(fp, badMounts)) continue;
                      let cst;
                      try { cst = fs.lstatSync(fp); } catch { continue; }
                      if (!cst.isFile() || cst.isSymbolicLink() || cst.nlink !== 1) continue;
                      numbered.push({ idx: Number(cent.name.slice(0, -6)), path: fp, stat: cst });
                    }
                    numbered.sort((a, b) => a.idx - b.idx);
                    const cutoffCount = Math.max(0, numbered.length - agyChunkKeep);
                    for (let i = 0; i < cutoffCount; i += 1) {
                      const item = numbered[i];
                      if (item.stat.mtimeMs / 1000 >= agyChunkCutoff) continue;
                      stats.agyChunksRemoved += 1;
                      stats.agyChunksBytesSaved += item.stat.size;
                      if (!dryRun) {
                        fs.rmSync(item.path, { force: true });
                        cdirChanged = true;
                        chunksRootChanged = true;
                        logsChanged = true;
                        sysgenChanged = true;
                      }
                    }
                    if (cdirChanged) {
                      try { fs.utimesSync(cdir, cdirSt.atime, cdirSt.mtime); } catch {}
                    }
                  }
                  if (chunksRootChanged) {
                    try { fs.utimesSync(chunksRoot, chunksRootSt.atime, chunksRootSt.mtime); } catch {}
                  }
                }

                // Prune aged extracted log media (>14d) inside .system_generated/logs/media
                const logMediaDir = path.join(logsDir, 'media');
                if (agyLogMediaCutoff > 0 && isSafeLocalPath(logMediaDir, badMounts) && fs.existsSync(logMediaDir)) {
                  const mediaSt = fs.lstatSync(logMediaDir);
                  let mediaChanged = false;
                  for (const { path: mf, stat: mst } of walkLocalFiles(logMediaDir, badMounts, 2)) {
                    if (mst.nlink !== 1 || mst.mtimeMs / 1000 >= agyLogMediaCutoff) continue;
                    stats.ephemeralRemoved += 1;
                    stats.ephemeralBytesSaved += mst.size;
                    if (!dryRun) {
                      fs.rmSync(mf, { force: true });
                      mediaChanged = true;
                      logsChanged = true;
                      sysgenChanged = true;
                    }
                  }
                  if (mediaChanged) {
                    try { fs.utimesSync(logMediaDir, mediaSt.atime, mediaSt.mtime); } catch {}
                  }
                }
                if (logsChanged) {
                  try { fs.utimesSync(logsDir, logsSt.atime, logsSt.mtime); } catch {}
                }
              }

              if (sysgenChanged) {
                try { fs.utimesSync(sysgen, sysgenSt.atime, sysgenSt.mtime); } catch {}
                try { fs.utimesSync(brainDir, brainSt.atime, brainSt.mtime); } catch {}
              }
            }

            const scratchDir = path.join(brainDir, 'scratch');
            if (isSafeLocalPath(scratchDir, badMounts) && fs.existsSync(scratchDir)) {
              const brainSt = fs.lstatSync(brainDir);
              const scratchSt = fs.lstatSync(scratchDir);
              let scratchChanged = false;
              for (const { path: sf, stat: st } of walkLocalFiles(scratchDir, badMounts, 4, protectScratch)) {
                if (sf.endsWith('.lock') || st.nlink !== 1 || st.mtimeMs / 1000 >= agyScratchCutoff) continue;
                if (!dryRun) {
                  // The inventory may be stale by the time a file is reached.
                  if (!isSafeLocalPath(sf, badMounts)) continue;
                  const current = fs.lstatSync(sf, { throwIfNoEntry: false });
                  if (!current?.isFile() || current.dev !== st.dev || current.ino !== st.ino
                    || current.nlink !== 1 || current.ctimeMs !== st.ctimeMs || current.mtimeMs !== st.mtimeMs) continue;
                  const pdir = path.dirname(sf);
                  if (nowPinned(scratchDir, pdir)) continue;
                  const pst = fs.lstatSync(pdir);
                  fs.unlinkSync(sf);
                  try { fs.utimesSync(pdir, pst.atime, pst.mtime); } catch {}
                  scratchChanged = true;
                }
                stats.agyScratchRemoved += 1;
                stats.agyScratchBytesSaved += st.size;
              }
              if (scratchChanged) {
                try { fs.utimesSync(scratchDir, scratchSt.atime, scratchSt.mtime); } catch {}
                try { fs.utimesSync(brainDir, brainSt.atime, brainSt.mtime); } catch {}
              }
            }
          }

          if (!activeAgySids.has(sid)) {
            const logsDir = path.join(brainDir, '.system_generated', 'logs');
            const compactPath = path.join(logsDir, 'transcript.jsonl');
            if (isSafeLocalPath(logsDir, badMounts) && fs.existsSync(compactPath)) {
              const fullLogPath = path.join(logsDir, 'transcript_full.jsonl');
              const fullGzPath = path.join(logsDir, 'transcript_full.jsonl.gz');
              try {
                if (fs.existsSync(fullLogPath) && isSafeLocalPath(fullLogPath, badMounts)) {
                  const flSt = fs.lstatSync(fullLogPath);
                  if (
                    flSt.isFile() && !flSt.isSymbolicLink() && flSt.nlink === 1
                    && flSt.size >= agyFullLogCompressBytes
                    && flSt.size <= 256 * 1024 * 1024
                    && flSt.mtimeMs / 1000 < agyFullLogCompressCutoff
                  ) {
                    const gzBuf = zlib.gzipSync(fs.readFileSync(fullLogPath), { level: 6 });
                    const saved = flSt.size - gzBuf.length;
                    if (saved > 0) {
                      stats.agyLogsCompressed += 1;
                      stats.agyLogsBytesSaved += saved;
                      if (!dryRun) {
                        const logsSt = fs.lstatSync(logsDir);
                        const tmpGz = `${fullGzPath}.${process.pid}.gc.tmp`;
                        try {
                          fs.writeFileSync(tmpGz, gzBuf, { mode: flSt.mode & 0o777 });
                          fs.utimesSync(tmpGz, flSt.atime, flSt.mtime);
                          fs.renameSync(tmpGz, fullGzPath);
                          fs.rmSync(fullLogPath, { force: true });
                        } finally {
                          try { if (fs.existsSync(tmpGz)) fs.rmSync(tmpGz, { force: true }); } catch {}
                        }
                        try { fs.utimesSync(logsDir, logsSt.atime, logsSt.mtime); } catch {}
                      }
                    }
                  }
                } else if (fs.existsSync(fullGzPath) && isSafeLocalPath(fullGzPath, badMounts)) {
                  const gzSt = fs.lstatSync(fullGzPath);
                  if (gzSt.isFile() && !gzSt.isSymbolicLink() && gzSt.nlink === 1 && gzSt.mtimeMs / 1000 < agyFullLogGzRetentionCutoff) {
                    stats.agyLogsCompressed += 1;
                    stats.agyLogsBytesSaved += gzSt.size;
                    if (!dryRun) {
                      const logsSt = fs.lstatSync(logsDir);
                      fs.rmSync(fullGzPath, { force: true });
                      try { fs.utimesSync(logsDir, logsSt.atime, logsSt.mtime); } catch {}
                    }
                  }
                }
              } catch (error) {
                if (error.code !== 'ENOENT') stats.warnings.push(`agy_logs:${sid}:${error.code || error.message}`);
              }
            }
          }
        }
      } catch (error) { if (error.code !== 'ENOENT') stats.warnings.push(`cleanup:${error.code || error.message}`); }
    }

    const convDir = path.join(agyBase, 'conversations');
    if (DatabaseSync && isSafeLocalPath(convDir, badMounts) && fs.existsSync(convDir)) {
      try {
        for (const ent of fs.readdirSync(convDir, { withFileTypes: true })) {
          if (!ent.isFile() || ent.isSymbolicLink() || !ent.name.endsWith('.db-wal')) continue;
          const sid = ent.name.slice(0, -7);
          if (!sid || activeAgySids.has(sid)) continue;
          const walPath = path.join(convDir, ent.name);
          const dbPath = path.join(convDir, `${sid}.db`);
          if (!isSafeLocalPath(walPath, badMounts) || !isSafeLocalPath(dbPath, badMounts)) continue;
          let walSt;
          let dbSt;
          try {
            walSt = fs.lstatSync(walPath);
            dbSt = fs.lstatSync(dbPath);
          } catch { continue; }
          if (!walSt.isFile() || walSt.isSymbolicLink() || walSt.size < agyDbWalCheckpointBytes) continue;
          if (!dbSt.isFile() || dbSt.isSymbolicLink() || dbSt.nlink !== 1) continue;
          if (dryRun) {
            stats.agyDbCheckpointed += 1;
            stats.agyDbBytesSaved += walSt.size;
            continue;
          }
          const beforeBytes = dbSt.size + walSt.size;
          const convSt = fs.lstatSync(convDir);
          let db = null;
          try {
            db = new DatabaseSync(dbPath, { timeout: 2000 });
            try { db.exec('PRAGMA wal_checkpoint(TRUNCATE)'); } catch {
              try { db.exec('PRAGMA wal_checkpoint(PASSIVE)'); } catch {}
            }
          } catch (error) {
            stats.warnings.push(`agy_db_wal:${sid}:${error.code || error.message}`);
            continue;
          } finally {
            try { db?.close(); } catch {}
            try { fs.utimesSync(dbPath, dbSt.atime, dbSt.mtime); } catch {}
            try { fs.utimesSync(convDir, convSt.atime, convSt.mtime); } catch {}
          }
          const afterWal = fs.existsSync(walPath) ? (fs.lstatSync(walPath).size || 0) : 0;
          const afterDb = fs.existsSync(dbPath) ? (fs.lstatSync(dbPath).size || 0) : beforeBytes;
          stats.agyDbCheckpointed += 1;
          if (beforeBytes > afterDb + afterWal) stats.agyDbBytesSaved += (beforeBytes - (afterDb + afterWal));
        }
      } catch (error) { if (error.code !== 'ENOENT') stats.warnings.push(`agy_db_wal:${error.code || error.message}`); }
    }

    const precompactDir = path.join(agyBase, 'conversations_precompact');
    const precompactCutoff = nowSec - Math.max(1, Number(agyPrecompactBackupDays) || AGY_PRECOMPACT_BACKUP_DAYS) * DAY_SEC;
    const compactStateFile = resolvedState ? path.join(resolvedState, 'lifecycle-agy-compact-state.json') : null;
    const compactState = loadAgyCompactState(compactStateFile);
    let compactStateDirty = false;
    if (isSafeLocalPath(precompactDir, badMounts) && fs.existsSync(precompactDir)) {
      try {
        const seenBackupSids = new Set();
        for (const ent of fs.readdirSync(precompactDir, { withFileTypes: true })) {
          if (ent.isSymbolicLink()) continue;
          let sid = '';
          if (ent.isFile()) {
            const match = /^(.+)\.db(?:-(?:wal|shm))?$/.exec(ent.name);
            if (!match) continue;
            sid = match[1];
          } else if (ent.isDirectory()) {
            sid = ent.name;
          } else {
            continue;
          }
          if (!sid || seenBackupSids.has(sid) || activeAgySids.has(sid)) continue;
          seenBackupSids.add(sid);
          const backupInfo = collectPrecompactBackup(precompactDir, sid, badMounts);
          if (backupInfo.unsafe || !backupInfo.exists) continue;
          const parentDbPath = path.join(convDir, `${sid}.db`);
          const parentDbExists = fs.existsSync(parentDbPath);
          const expired = backupInfo.newestMtimeSec < precompactCutoff;
          if (parentDbExists && !expired) continue;
          stats.agyPrecompactBackupsRemoved += 1;
          stats.agyPrecompactBackupBytesSaved += backupInfo.totalBytes;
          if (!dryRun) {
            if (parentDbExists && expired) {
              try {
                const parentSt = fs.lstatSync(parentDbPath);
                if (parentSt.isFile() && !parentSt.isSymbolicLink() && parentSt.mtimeMs / 1000 <= backupInfo.newestMtimeSec + 60) {
                  compactState[parentDbPath] = {
                    size: parentSt.size,
                    mtimeMs: Math.trunc(parentSt.mtimeMs),
                    compactedAt: nowMs,
                  };
                  compactStateDirty = true;
                }
              } catch { /* ignore */ }
            }
            await removePrecompactBackup(precompactDir, sid, badMounts);
          }
        }
      } catch (error) {
        if (error.code !== 'ENOENT') stats.warnings.push(`agy_precompact_gc:${error.code || error.message}`);
      }
    }

    const effectiveAgyBin = agyBin || externalBridge?.resolveBinaries?.()?.agyBin || null;
    const compactRunner = typeof agyCompactRunner === 'function'
      ? agyCompactRunner
      : (effectiveAgyBin && path.basename(gh) === '.gemini' ? defaultRunAgyConversationsCompact : null);
    if (agyCompactEnabled && compactRunner && isSafeLocalPath(convDir, badMounts) && fs.existsSync(convDir)) {
      const compactMinBytes = Math.max(1, Number(agyCompactMinBytes) || AGY_COMPACT_MIN_BYTES);
      const compactIdleCutoff = nowSec - Math.max(10, Number(agyCompactIdleMins) || AGY_COMPACT_IDLE_MINS) * 60;
      const compactMax = Math.max(1, Math.trunc(Number(agyCompactMaxPerRun) || AGY_COMPACT_MAX_PER_RUN));
      try {
        const candidates = [];
        for (const ent of fs.readdirSync(convDir, { withFileTypes: true })) {
          if (!ent.isFile() || ent.isSymbolicLink() || !ent.name.endsWith('.db')) continue;
          const sid = ent.name.slice(0, -3);
          if (!sid || activeAgySids.has(sid) || runningAgySids.has(sid)) continue;
          const dbInfo = collectDbSidecars(convDir, sid, badMounts);
          if (dbInfo.unsafe || !fs.existsSync(dbInfo.dbPath)) continue;
          let dbSt;
          try { dbSt = fs.lstatSync(dbInfo.dbPath); } catch { continue; }
          if (!dbSt.isFile() || dbSt.isSymbolicLink() || dbSt.nlink !== 1) continue;
          if (dbInfo.totalBytes < compactMinBytes) continue;
          if (dbInfo.newestMtimeSec >= compactIdleCutoff) continue;
          const existingBackup = fs.existsSync(precompactDir)
            ? collectPrecompactBackup(precompactDir, sid, badMounts)
            : { exists: false, unsafe: false };
          if (existingBackup.unsafe || existingBackup.exists) continue;
          const prev = compactState[dbInfo.dbPath];
          if (prev && prev.size === dbSt.size && prev.mtimeMs === Math.trunc(dbSt.mtimeMs)) continue;
          candidates.push({
            sid,
            dbPath: dbInfo.dbPath,
            beforeBytes: dbInfo.totalBytes,
          });
        }
        candidates.sort((a, b) => b.beforeBytes - a.beforeBytes);
        const batch = candidates.slice(0, compactMax);
        if (batch.length > 0) {
          if (dryRun) {
            stats.agyConversationsCompacted += batch.length;
          } else {
            await compactRunner({
              agyBin: effectiveAgyBin,
              geminiHome: gh,
              agyBase,
              convDir,
              precompactDir,
              sids: batch.map((c) => c.sid),
              timeoutMs: AGY_COMPACT_TIMEOUT_MS,
            });
            for (const item of batch) {
              const afterInfo = collectDbSidecars(convDir, item.sid, badMounts);
              const backupAfter = fs.existsSync(precompactDir)
                ? collectPrecompactBackup(precompactDir, item.sid, badMounts)
                : { exists: false };
              const saved = afterInfo.unsafe ? 0 : Math.max(0, item.beforeBytes - afterInfo.totalBytes);
              if (saved > 0 || backupAfter.exists) {
                stats.agyConversationsCompacted += 1;
                stats.agyCompactBytesSaved += saved;
              }
              try {
                const postSt = fs.lstatSync(item.dbPath);
                if (postSt.isFile() && !postSt.isSymbolicLink()) {
                  compactState[item.dbPath] = {
                    size: postSt.size,
                    mtimeMs: Math.trunc(postSt.mtimeMs),
                    compactedAt: nowMs,
                  };
                  compactStateDirty = true;
                }
              } catch { /* ignore */ }
            }
          }
        }
      } catch (error) {
        if (error.code !== 'ENOENT') stats.warnings.push(`agy_compact:${error.code || error.message}`);
      }
    }
    if (compactStateDirty && !dryRun) saveAgyCompactState(compactStateFile, compactState);
  }

  const dshPatchCutoff = nowSec - DSH_PATCH_HOURS * 3600;
  const dshAttachCutoff = nowSec - EPHEMERAL_DAYS * DAY_SEC;
  for (const dh of dHomes) {
    for (const [sub, cut, depth] of [['patches', dshPatchCutoff, 2], ['attachments', dshAttachCutoff, 5], [path.join('cache', 'attachments'), dshAttachCutoff, 5]]) {
      const subDir = path.join(dh, sub);
      for (const { path: fp, stat: st } of walkLocalFiles(subDir, badMounts, depth)) {
        if (st.nlink !== 1 || st.mtimeMs / 1000 >= cut) continue;
        if (!dryRun) {
          const pdir = path.dirname(fp);
          let pst = null;
          try { pst = fs.lstatSync(pdir); } catch {}
          fs.rmSync(fp, { force: true });
          if (pst) { try { fs.utimesSync(pdir, pst.atime, pst.mtime); } catch {} }
        }
        stats.ephemeralRemoved += 1;
        stats.ephemeralBytesSaved += st.size;
      }
      if (!dryRun) pruneEmptyAgedDirs(subDir, cut, badMounts);
    }
    const projCacheSessions = path.join(dh, 'storages', 'session_projcache', 'sessions');
    for (const { path: fp, stat: st } of walkLocalFiles(projCacheSessions, badMounts, 0)) {
      if (!path.basename(fp).endsWith('.tmp') || st.nlink !== 1 || st.mtimeMs / 1000 >= dshPatchCutoff) continue;
      if (!dryRun) fs.rmSync(fp, { force: true });
      stats.ephemeralRemoved += 1;
      stats.ephemeralBytesSaved += st.size;
    }
  }

  const snapCutoff = nowSec - EPHEMERAL_DAYS * DAY_SEC;
  const pluginCatCutoff = nowSec - CODEX_PLUGIN_CACHE_DAYS * DAY_SEC;
  const codexCacheCutoff = nowSec - Math.max(1, codexCacheDays) * DAY_SEC;
  const dotTmpCutoff = nowSec - CODEX_DOT_TMP_HOURS * 3600;
  const codexTmpCutoff = nowSec - CODEX_TMP_DAYS * DAY_SEC;
  const logDbCutoffSec = Math.floor(nowSec - CODEX_LOG_DB_DAYS * DAY_SEC);

  for (const ch of cHomes) {
    for (const { path: fp, stat: st } of walkLocalFiles(path.join(ch, 'shell_snapshots'), badMounts, 0)) {
      if (st.nlink !== 1 || st.mtimeMs / 1000 >= snapCutoff) continue;
      if (!dryRun) fs.rmSync(fp, { force: true });
      stats.ephemeralRemoved += 1;
      stats.ephemeralBytesSaved += st.size;
    }
    const seenCacheFiles = new Set();
    for (const { path: fp, stat: st } of walkLocalFiles(path.join(ch, 'cache', 'remote_plugin_catalog'), badMounts, 0)) {
      if (!fp.endsWith('.json') || st.nlink !== 1 || st.mtimeMs / 1000 >= pluginCatCutoff) continue;
      seenCacheFiles.add(fp);
      if (!dryRun) fs.rmSync(fp, { force: true });
      stats.historyCacheRemoved += 1;
      stats.historyCacheBytesSaved += st.size;
    }
    const cacheRoot = path.join(ch, 'cache');
    for (const { path: fp, stat: st } of walkLocalFiles(cacheRoot, badMounts, 6)) {
      if (seenCacheFiles.has(fp) || fp.endsWith('.lock') || st.nlink !== 1) continue;
      if (st.mtimeMs / 1000 >= codexCacheCutoff || st.atimeMs / 1000 >= codexCacheCutoff) continue;
      if (!dryRun) fs.rmSync(fp, { force: true });
      stats.historyCacheRemoved += 1;
      stats.historyCacheBytesSaved += st.size;
    }
    if (!dryRun) pruneEmptyAgedDirs(cacheRoot, codexCacheCutoff, badMounts);
    for (const [tmpName, cut] of [['.tmp', dotTmpCutoff], ['tmp', codexTmpCutoff]]) {
      const tmpRoot = path.join(ch, tmpName);
      if (!isSafeLocalPath(tmpRoot, badMounts)) continue;
      try {
        const rootSt = fs.lstatSync(tmpRoot);
        if (rootSt.isSymbolicLink() || !rootSt.isDirectory()) continue;
        for (const ent of fs.readdirSync(tmpRoot, { withFileTypes: true })) {
          const full = path.join(tmpRoot, ent.name);
          if (ent.isSymbolicLink() || !isSafeLocalPath(full, badMounts)) continue;
          const st = fs.lstatSync(full);
          if (st.isSymbolicLink() || st.dev !== rootSt.dev) continue;
          const info = st.isDirectory()
            ? dirStats(full, badMounts)
            : { newestMtimeSec: st.mtimeMs / 1000, totalBytes: st.size };
          if (info.newestMtimeSec >= cut) continue;
          if (!dryRun) await removeOwnedLocalTree(full);
          stats.ephemeralRemoved += 1;
          stats.ephemeralBytesSaved += info.totalBytes;
        }
      } catch (error) { if (error.code !== 'ENOENT') stats.warnings.push(`cleanup:${error.code || error.message}`); }
    }

  }

  if (DatabaseSync) {
    const seenLogDbs = new Set();
    const candidateLogDbs = [
      ...cHomes.flatMap((ch) => [path.join(ch, 'logs_2.sqlite'), path.join(ch, 'sqlite', 'logs_2.sqlite')]),
      ...cLogDirs.map((ld) => path.join(ld, 'logs_2.sqlite')),
    ];
    for (const ldb of candidateLogDbs) {
        if (!isSafeLocalPath(ldb, badMounts)) continue;
        let realLdb = '';
        try {
          const lst = fs.lstatSync(ldb);
          if (lst.isSymbolicLink() || !lst.isFile() || lst.nlink !== 1) continue;
          realLdb = fs.realpathSync(ldb);
          if (seenLogDbs.has(realLdb)) continue;
          seenLogDbs.add(realLdb);
        } catch {
          continue;
        }
        const walPath = `${ldb}-wal`;
        let walSz = 0;
        try {
          const wst = fs.lstatSync(walPath);
          if (wst.isFile() && !wst.isSymbolicLink()) walSz = wst.size;
        } catch (error) { if (error.code !== 'ENOENT') stats.warnings.push(`cleanup:${error.code || error.message}`); }
        try {
          const db = new DatabaseSync(ldb, { timeout: 2500 });
          try {
            const countRow = db.prepare('SELECT count(*) AS cnt, coalesce(sum(length(feedback_log_body)), 0) AS bytes FROM logs WHERE ts < ?').get(logDbCutoffSec);
            const cnt = Number(countRow?.cnt || 0);
            const approxBytes = Number(countRow?.bytes || 0);
            if (cnt <= 0 && walSz < CODEX_LOG_WAL_CHECKPOINT_BYTES) continue;
            if (dryRun) {
              stats.sqliteLogsDeleted += cnt;
              stats.sqliteBytesSaved += approxBytes + (walSz >= CODEX_LOG_WAL_CHECKPOINT_BYTES ? walSz : 0);
              continue;
            }
            const beforeBytes = fs.lstatSync(ldb).size + walSz;
            let deleted = 0;
            const delStmt = db.prepare('DELETE FROM logs WHERE rowid IN (SELECT rowid FROM logs WHERE ts < ? LIMIT 5000)');
            while (cnt > 0) {
              const r = delStmt.run(logDbCutoffSec);
              const changes = Number(r?.changes || 0);
              deleted += changes;
              if (changes < 5000) break;
            }
            try { db.exec('PRAGMA wal_checkpoint(TRUNCATE)'); } catch {
              try { db.exec('PRAGMA wal_checkpoint(PASSIVE)'); } catch (error) { if (error.code !== 'ENOENT') stats.warnings.push(`cleanup:${error.code || error.message}`); }
            }
            stats.sqliteLogsDeleted += deleted;
            const afterWal = fs.existsSync(walPath) ? fs.lstatSync(walPath).size : 0;
            const afterBytes = fs.lstatSync(ldb).size + afterWal;
            if (beforeBytes > afterBytes) stats.sqliteBytesSaved += (beforeBytes - afterBytes);
          } finally {
            try { db.close(); } catch {}
          }
        } catch (error) { stats.warnings.push(`sqlite_logs:${error.code || error.message}`); }
    }

    // Native Codex thread_history_1.sqlite: never delete rows or alter schema
    // (official thread/delete owns rows); only WAL-checkpoint and VACUUM when
    // dead freelist slack exceeds both size and ratio thresholds.
    const seenHistoryDbs = new Set();
    const candidateHistoryDbs = cHomes.flatMap((ch) => [
      path.join(ch, 'thread_history_1.sqlite'),
      path.join(ch, 'sqlite', 'thread_history_1.sqlite'),
    ]);
    for (const hdb of candidateHistoryDbs) {
      if (!isSafeLocalPath(hdb, badMounts)) continue;
      let realHdb = '';
      try {
        const hst = fs.lstatSync(hdb);
        if (hst.isSymbolicLink() || !hst.isFile() || hst.nlink !== 1) continue;
        realHdb = fs.realpathSync(hdb);
        if (seenHistoryDbs.has(realHdb)) continue;
        seenHistoryDbs.add(realHdb);
      } catch {
        continue;
      }
      const walPath = `${hdb}-wal`;
      let walSz = 0;
      try {
        const wst = fs.lstatSync(walPath);
        if (wst.isFile() && !wst.isSymbolicLink()) walSz = wst.size;
      } catch (error) { if (error.code !== 'ENOENT') stats.warnings.push(`cleanup:${error.code || error.message}`); }
      try {
        const db = new DatabaseSync(hdb, { timeout: 2500 });
        let closed = false;
        const closeDb = () => {
          if (closed) return;
          closed = true;
          try { db.close(); } catch {}
        };
        try {
          const pageCount = Number(db.prepare('PRAGMA page_count').get()?.page_count || 0);
          const freelistCount = Number(db.prepare('PRAGMA freelist_count').get()?.freelist_count || 0);
          const pageSize = Number(db.prepare('PRAGMA page_size').get()?.page_size || 4096);
          const freelistBytes = freelistCount * pageSize;
          const freelistRatio = pageCount > 0 ? freelistCount / pageCount : 0;
          const needsVacuum = freelistBytes >= CODEX_HISTORY_VACUUM_MIN_FREE_BYTES
            && freelistRatio >= CODEX_HISTORY_VACUUM_MIN_FREE_RATIO;
          const needsCheckpoint = walSz >= CODEX_LOG_WAL_CHECKPOINT_BYTES;
          if (!needsVacuum && !needsCheckpoint) continue;
          if (dryRun) {
            stats.codexHistoryCompacted += 1;
            stats.sqliteBytesSaved += (needsVacuum ? freelistBytes : 0) + (needsCheckpoint ? walSz : 0);
            continue;
          }
          const beforeBytes = fs.lstatSync(hdb).size + walSz;
          let compacted = false;
          try {
            db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
            compacted = true;
          } catch {
            try {
              db.exec('PRAGMA wal_checkpoint(PASSIVE)');
              compacted = true;
            } catch { /* ignore busy */ }
          }
          if (needsVacuum) {
            try {
              db.exec('VACUUM');
              compacted = true;
              try { db.exec('PRAGMA wal_checkpoint(TRUNCATE)'); } catch { /* ignore busy */ }
            } catch (error) {
              const msg = String(error?.message || error || '');
              if (!/locked|busy/i.test(msg)) stats.warnings.push(`sqlite_history:${error.code || msg}`);
            }
          }
          closeDb();
          const afterWal = fs.existsSync(walPath) ? fs.lstatSync(walPath).size : 0;
          const afterBytes = fs.lstatSync(hdb).size + afterWal;
          if (beforeBytes > afterBytes) stats.sqliteBytesSaved += (beforeBytes - afterBytes);
          if (compacted) stats.codexHistoryCompacted += 1;
        } finally {
          closeDb();
        }
      } catch (error) {
        const msg = String(error?.message || error || '');
        if (!/locked|busy/i.test(msg)) stats.warnings.push(`sqlite_history:${error.code || msg}`);
      }
    }
  }

  }
  // Reference receipts describe one exact immutable file version. Incomplete
  // slices never authorize deletion, and changes invalidate only their scope.
  const agyRefs = new Set(activeAgySids), dshRefs = new Set(activeDshSids);
  const views = new Map();
  for (const sdir of allStateDirs) {
    const dir = path.join(sdir, 'external-turns');
    const view = {stateDir:sdir, dir, directoryVersion:null, files:[], complete:true};
    views.set(sdir,view);
    try {
      if (!isSafeLocalPath(dir,badMounts)) throw new Error('unsafe ledger scope');
      let entries;
      try { view.directoryVersion=ledgerVersion(fs.lstatSync(dir,{bigint:true})); entries=fs.readdirSync(dir,{withFileTypes:true}); }
      catch(error){if(error.code==='ENOENT')entries=[];else throw error;}
      if(entries.length>10_000)throw new Error('ledger inventory budget exceeded');
      const cacheDir=path.join(sdir,'lifecycle-references');
      await pruneReferenceReceipts(cacheDir,entries.filter(e=>e.name.endsWith('.json')).map(e=>path.join(dir,e.name)),{dryRun,now:nowMs});
      for(const ent of entries) {
        if(!ent.name.endsWith('.json'))continue;
        const file=path.join(dir,ent.name);
        try {
          if(!isSafeLocalPath(file,badMounts)||!ent.isFile())throw new Error('unsafe ledger entry');
          stats.ledgerFilesScanned++;
          const scanned=await scanLedgerReferences(file,{...referenceScanOptions,cacheDir,persist:!dryRun});
          stats.referenceBytesRead+=scanned.bytesRead||0;
          if(!scanned.complete){view.complete=false;stats.referenceScanPending=true;stats.deferred.push(`ledger_${scanned.reason}:${ent.name}`);continue;}
          if(scanned.cached)stats.referenceCacheHits++;
          view.files.push({file,version:scanned.version});
          for(const [engine,refs] of [['agy',agyRefs],['dsh',dshRefs]])for(const sid of scanned.refs[engine])refs.add(sid);
          if(scanned.inProgress||activeThreadIds.has(ent.name.slice(0,-5)))stats.skippedActive++;
        }catch(error){view.complete=false;if(error.code==='ENOENT')stats.referenceScanPending=true;stats.warnings.push(`ledger_reference_read:${ent.name}:${error.message}`);}
      }
      const coldFile = path.join(sdir, 'cold-turns.sqlite');
      if (isSafeLocalPath(coldFile, badMounts) && fs.existsSync(coldFile)) {
        const sharedCold = externalBridge?.getColdArchive?.(sdir) || null;
        const coldStore = sharedCold || new ColdTurnArchive(sdir);
        try {
          const coldRefs = coldStore.collectAllRefs();
          for (const [engine, refs] of [['agy', agyRefs], ['dsh', dshRefs]]) {
            for (const sid of coldRefs[engine]) refs.add(sid);
          }
        } catch (error) {
          view.complete = false;
          stats.warnings.push(`cold_reference_read:${sdir}:${error.message}`);
        } finally {
          if (!sharedCold) coldStore.close();
        }
      }
    }catch(error){view.complete=false;stats.warnings.push(`ledger_scope:${sdir}:${error.message}`);}
  }
  function fresh(view) {
    if(!view?.complete)return false;
    try {
      if(view.directoryVersion===null)return !fs.existsSync(view.dir);
      if(ledgerVersion(fs.lstatSync(view.dir,{bigint:true}))!==view.directoryVersion)return false;
      return view.files.every(({file,version})=>ledgerVersion(fs.lstatSync(file,{bigint:true}))===version);
    }catch{return false;}
  }
  for(const view of views.values()) {
    if(view.complete&&!fresh(view)){view.complete=false;stats.referenceScanPending=true;stats.deferred.push(`reference_scope_changed:${view.stateDir}`);}
    stats.referenceScopes.push({stateDir:view.stateDir,complete:view.complete,ledgers:view.files.length});
  }
  stats.referenceGraphComplete=stats.referenceGraphComplete&&[...views.values()].every(v=>v.complete);
  function canPruneHome(home) {
    if(!referenceGraphComplete)return false;
    const dependencies=homeReferenceScopes?.[home] || rawStateDirs;
    if(!Array.isArray(dependencies)||!dependencies.length)return false;
    const ok=dependencies.every(sdir=>{
      const view=views.get(path.resolve(sdir));
      if(fresh(view))return true;
      if(view?.complete){
        view.complete=false;stats.referenceGraphComplete=false;stats.referenceScanPending=true;
        const report=stats.referenceScopes.find(item=>item.stateDir===view.stateDir);if(report)report.complete=false;
      }
      return false;
    });
    if(!ok && !stats.deferred.includes(`orphan_home:incomplete_references:${home}`))stats.deferred.push(`orphan_home:incomplete_references:${home}`);
    return ok;
  }
  // Recheck immediately before each deletion: scanning yields to writers. Old
  // receipts or a changed inventory must not authorize removal later in the pass.
  function mayDelete(home,engine,sid) {
    if(!canPruneHome(home)){stats.referenceScanPending=true;return false;}
    for(const run of externalBridge?.activeRuns?.values?.() || [])if(run?.engine===engine)return false;
    for(const entry of externalBridge?.agyAcpPool?.entries?.values?.() || [])if(engine==='agy'&&entry?.agySessionId===sid)return false;
    return true;
  }
  const orphanCutoffSec = nowSec - Math.max(1, Math.min(retentionDays, orphanRetentionDays)) * DAY_SEC;
  const parsedUngatedDays = Number(orphanUngatedFallbackDays);
  const ungatedFallbackAllowed = !gate.enabled && Number.isFinite(parsedUngatedDays) && parsedUngatedDays >= 7;
  const ungatedCutoffSec = ungatedFallbackAllowed ? (nowSec - parsedUngatedDays * DAY_SEC) : -Infinity;
  if (ungatedFallbackAllowed) {
    stats.orphanUngatedFallbackUsed = true;
  }
  if (!stats.referenceGraphComplete) {
    stats.deferred.push('orphan_gc:incomplete_reference_graph');
  }
  if (!gate.enabled && !ungatedFallbackAllowed) {
    stats.deferred.push('orphan_gc:summary_state_unavailable');
  }

  for (const gh of gHomes) {
    if (!canPruneHome(gh)) continue;
    const agyBase = path.join(gh, 'antigravity-cli');
    const brainRoot = path.join(agyBase, 'brain');
    const convDir = path.join(agyBase, 'conversations');
    const precompactDir = path.join(agyBase, 'conversations_precompact');
    const handledAgySids = new Set();

    if (isSafeLocalPath(brainRoot, badMounts) && fs.existsSync(brainRoot)) {
      try {
        for (const ent of fs.readdirSync(brainRoot, { withFileTypes: true })) {
          if (!ent.isDirectory() || ent.isSymbolicLink() || agyRefs.has(ent.name)) continue;
          const sid = ent.name;
          handledAgySids.add(sid);
          const child = path.join(brainRoot, sid);
          const scratch = path.join(child, 'scratch');
          const { newestMtimeSec, totalBytes } = dirStats(child, badMounts, (dir, entries) =>
            (dir === scratch || dir.startsWith(scratch + path.sep)) && protectScratch(dir, entries));
          if (!Number.isFinite(newestMtimeSec)) continue;
          const dbInfo = collectDbSidecars(convDir, sid, badMounts);
          const preInfo = fs.existsSync(precompactDir)
            ? collectPrecompactBackup(precompactDir, sid, badMounts)
            : { exists: false, totalBytes: 0, unsafe: false };
          if (dbInfo.unsafe || preInfo.unsafe) {
            if (gate.enabled) stats.skippedUnsummarized += 1;
            continue;
          }
          const latestMtimeSec = Math.max(newestMtimeSec, dbInfo.newestMtimeSec);
          if (latestMtimeSec >= orphanCutoffSec) continue;
          const inspection = inspectAgySession(child, dbInfo, DatabaseSync, badMounts);
          if (inspection.kind === 'empty') {
            if (!mayDelete(gh, 'agy', sid)) continue;
            if (!dryRun) {
              await removeOwnedLocalTree(child);
              removeDbSidecars(convDir, sid, badMounts);
              if (preInfo.exists) await removePrecompactBackup(precompactDir, sid, badMounts);
            }
            stats.orphanBrainRemoved += 1;
            stats.orphanBrainBytesSaved += totalBytes + dbInfo.totalBytes + preInfo.totalBytes;
            continue;
          }
          if (!gate.enabled) {
            if (!ungatedFallbackAllowed || latestMtimeSec >= ungatedCutoffSec) continue;
          } else {
            if (inspection.kind === 'unreadable') {
              stats.skippedUnsummarized += 1;
              continue;
            }
            const allowed = inspection.kind === 'dialogue'
              ? gate.allowsDayMap(inspection.dayMaxTsMap, inspection.latestContentTsSec, { agent: 'antigravity', sessionId: sid })
              : gate.allowsTs(newestMtimeSec, nowSec, { agent: 'antigravity', sessionId: sid });
            if (!allowed) {
              stats.skippedUnsummarized += 1;
              continue;
            }
          }
          if (!mayDelete(gh, 'agy', sid)) continue;
          if (!dryRun) {
            await removeOwnedLocalTree(child);
            removeDbSidecars(convDir, sid, badMounts);
            if (preInfo.exists) await removePrecompactBackup(precompactDir, sid, badMounts);
          }
          stats.orphanBrainRemoved += 1;
          stats.orphanBrainBytesSaved += totalBytes + dbInfo.totalBytes + preInfo.totalBytes;
        }
      } catch (error) { if (error.code !== 'ENOENT') stats.warnings.push(`cleanup:${error.code || error.message}`); }
    }

    if (isSafeLocalPath(convDir, badMounts) && fs.existsSync(convDir)) {
      try {
        for (const ent of fs.readdirSync(convDir, { withFileTypes: true })) {
          if (!ent.isFile() || ent.isSymbolicLink()) continue;
          const match = /^(.+)\.db(?:-(?:wal|shm))?$/.exec(ent.name);
          if (!match) continue;
          const sid = match[1];
          if (handledAgySids.has(sid) || agyRefs.has(sid)) continue;
          handledAgySids.add(sid);
          const dbInfo = collectDbSidecars(convDir, sid, badMounts);
          const preInfo = fs.existsSync(precompactDir)
            ? collectPrecompactBackup(precompactDir, sid, badMounts)
            : { exists: false, totalBytes: 0, unsafe: false };
          if (dbInfo.unsafe || preInfo.unsafe || dbInfo.sidecars.length === 0) continue;
          const pairedBrain = path.join(brainRoot, sid);
          if (fs.existsSync(pairedBrain)) continue;
          if (dbInfo.newestMtimeSec >= orphanCutoffSec) continue;
          const emptyDb = isZeroStepAgyDb(dbInfo, DatabaseSync, badMounts);
          if (!emptyDb) {
            if (!gate.enabled) {
              if (!ungatedFallbackAllowed || dbInfo.newestMtimeSec >= ungatedCutoffSec) continue;
            } else if (!gate.allowsTs(dbInfo.newestMtimeSec, nowSec, { agent: 'antigravity', sessionId: sid })) {
              stats.skippedUnsummarized += 1;
              continue;
            }
          }
          if (!mayDelete(gh, 'agy', sid)) continue;
          if (!dryRun) {
            removeDbSidecars(convDir, sid, badMounts);
            if (preInfo.exists) await removePrecompactBackup(precompactDir, sid, badMounts);
          }
          stats.orphanBrainRemoved += 1;
          stats.orphanBrainBytesSaved += dbInfo.totalBytes + preInfo.totalBytes;
        }
      } catch (error) { if (error.code !== 'ENOENT') stats.warnings.push(`cleanup:${error.code || error.message}`); }
    }
  }

  for (const dh of dHomes) {
    if (!canPruneHome(dh)) continue;
    const sroot = path.join(dh, 'sessions');
    const liveDshSessionIds = new Set();
    let sessionsOk = true;
    if (isSafeLocalPath(sroot, badMounts) && fs.existsSync(sroot)) {
      try {
        if (gate.enabled || ungatedFallbackAllowed) {
          for (const ns of fs.readdirSync(sroot, { withFileTypes: true })) {
            if (!ns.isDirectory() || ns.isSymbolicLink()) continue;
            const nsDir = path.join(sroot, ns.name);
            if (!isSafeLocalPath(nsDir, badMounts)) { sessionsOk = false; continue; }
            for (const sess of fs.readdirSync(nsDir, { withFileTypes: true })) {
              if (!sess.isDirectory() || sess.isSymbolicLink()) continue;
              const sessDir = path.join(nsDir, sess.name);
              const rawSid = sess.name.startsWith('session-') ? sess.name.slice(8) : sess.name;
              const dshSidCandidates = [...new Set([sess.name, rawSid, `session-${rawSid}`])];
              const keepLive = () => { for (const id of dshSidCandidates) liveDshSessionIds.add(id); };
              if (!isSafeLocalPath(sessDir, badMounts) || dshSidCandidates.some((id) => dshRefs.has(id))) { keepLive(); continue; }
              const { newestMtimeSec, totalBytes } = dirStats(sessDir, badMounts);
              if (newestMtimeSec >= orphanCutoffSec) { keepLive(); continue; }
              if (!gate.enabled) {
                if (newestMtimeSec >= ungatedCutoffSec) { keepLive(); continue; }
              } else {
                const dinspection = inspectDshTranscript(sessDir, badMounts);
                if (dinspection.kind === 'unreadable') { stats.skippedUnsummarized += 1; keepLive(); continue; }
                const allowed = dinspection.kind === 'dialogue'
                  ? dshSidCandidates.some((id) => gate.allowsDayMap(dinspection.dayMaxTsMap, dinspection.latestContentTsSec, { agent: 'dsh', sessionId: id }))
                  : dshSidCandidates.some((id) => gate.allowsTs(newestMtimeSec, nowSec, { agent: 'dsh', sessionId: id }));
                if (!allowed) { stats.skippedUnsummarized += 1; keepLive(); continue; }
              }
              if (dshSidCandidates.some((id) => !mayDelete(dh, 'dsh', id))) { keepLive(); continue; }
              if (!dryRun) await removeOwnedLocalTree(sessDir);
              stats.orphanDshRemoved += 1;
              stats.orphanDshBytesSaved += totalBytes;
            }
          }
        } else { sessionsOk = false; }
        if (!dryRun) pruneEmptyAgedDirs(sroot, orphanCutoffSec, badMounts);
      } catch (error) {
        sessionsOk = false;
        if (error.code !== 'ENOENT') stats.warnings.push(`cleanup:${error.code || error.message}`);
      }
    } else if (fs.existsSync(sroot)) { sessionsOk = false; }

    const projCacheDir = path.join(dh, 'storages', 'session_projcache', 'sessions');
    if (sessionsOk && (gate.enabled || ungatedFallbackAllowed) && isSafeLocalPath(projCacheDir, badMounts) && fs.existsSync(projCacheDir)) {
      const projCutoffSec = gate.enabled ? orphanCutoffSec : ungatedCutoffSec;
      for (const { path: fp, stat: st } of walkLocalFiles(projCacheDir, badMounts, 0)) {
        const fname = path.basename(fp);
        if (!fname.endsWith('.json') || st.nlink !== 1 || st.mtimeMs / 1000 >= projCutoffSec) continue;
        const base = fname.slice(0, -5);
        const rawSid = base.startsWith('session-') ? base.slice(8) : base;
        const cands = [...new Set([base, rawSid, `session-${rawSid}`])];
        if (cands.some((id) => liveDshSessionIds.has(id) || dshRefs.has(id) || activeDshSids.has(id))) continue;
        if (cands.some((id) => !mayDelete(dh, 'dsh', id))) continue;
        if (!dryRun) fs.rmSync(fp, { force: true });
        stats.ephemeralRemoved += 1;
        stats.ephemeralBytesSaved += st.size;
      }
    }
  }

  // Phase 3: Fail-closed history-assets/<project-hash>/registered/ orphan GC
  if (!referencesOnly && pruneRegisteredAssets && stats.referenceGraphComplete) {
    const registeredRoots = [];
    for (const sdir of allStateDirs) {
      const haRoot = path.join(sdir, 'history-assets');
      if (!isSafeLocalPath(haRoot, badMounts) || !fs.existsSync(haRoot)) continue;
      try {
        for (const ent of fs.readdirSync(haRoot, { withFileTypes: true })) {
          if (!ent.isDirectory() || ent.isSymbolicLink() || !/^[a-f0-9]{24}$/.test(ent.name)) continue;
          const projDir = path.join(haRoot, ent.name);
          const regDir = path.join(projDir, 'registered');
          if (isSafeLocalPath(regDir, badMounts) && fs.existsSync(regDir)) {
            registeredRoots.push(projDir);
          }
        }
      } catch (error) {
        if (error.code !== 'ENOENT') stats.warnings.push(`registered_assets:${error.code || error.message}`);
      }
    }
    if (registeredRoots.length) {
      const assetRefs = await collectRegisteredAssetReferences({ allStateDirs, cHomes, badMounts, externalBridge, stats });
      if (!assetRefs.complete) {
        stats.deferred.push('registered_assets_gc:incomplete_references');
      } else {
        const minAgeMs = Math.max(1, Number(registeredAssetOrphanDays) || DEFAULT_REGISTERED_ASSET_ORPHAN_DAYS) * DAY_SEC * 1000;
        for (const projDir of registeredRoots) {
          try {
            const store = new HistoryAssets(projDir);
            const res = await store.pruneOrphanRegistered({
              referencedPathHashes: assetRefs.pathHashes,
              referencedAssetNames: assetRefs.assetNames,
              minAgeMs,
              now: nowMs,
              dryRun,
            });
            stats.orphanRegisteredAssetsRemoved += res.refsRemoved + res.assetsRemoved;
            stats.orphanRegisteredAssetsBytesSaved += res.bytesSaved;
          } catch (error) {
            stats.warnings.push(`registered_assets:${error.code || error.message}`);
          }
        }
      }
    }
  }

  // Phase 3b: Fail-closed orphan cold-turns.sqlite thread GC & freelist vacuum.
  // Orphaned rows (no hot ledger, inactive, aged & SummaryGate-cleared) are pruned,
  // and bloated freelist pages (>= 8 MiB) are reclaimed via VACUUM + WAL TRUNCATE.
  if (!referencesOnly && stats.referenceGraphComplete) {
    const canDeleteOrphanCold = (newestSec) => {
      if (!Number.isFinite(newestSec) || newestSec <= 0) return false;
      if (gate.enabled) {
        if (newestSec >= orphanCutoffSec) return false;
        if (gate.maxCompletedDay === '9999-12-31') return true;
        return Boolean(gate.maxCompletedDay && shanghaiDayString(newestSec) < gate.maxCompletedDay);
      }
      if (ungatedFallbackAllowed) return newestSec < ungatedCutoffSec;
      return false;
    };
    for (const sdir of allStateDirs) {
      const view = views.get(path.resolve(sdir));
      if (!fresh(view)) continue;
      const coldFile = path.join(sdir, 'cold-turns.sqlite');
      if (!isSafeLocalPath(coldFile, badMounts) || !fs.existsSync(coldFile)) continue;
      const sharedCold = externalBridge?.getColdArchive?.(sdir) || null;
      const coldStore = sharedCold || new ColdTurnArchive(sdir);
      try {
        const ledgerDir = path.join(sdir, 'external-turns');
        const liveTids = new Set(view.files.map(({ file }) => path.basename(file, '.json')));
        let deletedAny = false;
        for (const tid of coldStore.listThreadIds()) {
          if (!tid || liveTids.has(tid) || activeThreadIds.has(tid)) continue;
          const ledgerPath = path.join(ledgerDir, `${tid}.json`);
          if (fs.existsSync(ledgerPath)) continue;
          const newestSec = coldStore.maxTimestampSecForThread(tid);
          if (!canDeleteOrphanCold(newestSec)) continue;
          if (!fresh(view)) break;
          if (dryRun) {
            const cnt = coldStore.countForThread(tid);
            stats.orphanColdTurnsRemoved += Math.max(1, cnt);
          } else {
            const del = coldStore.deleteThread(tid);
            if (del.removedCount > 0) {
              stats.orphanColdTurnsRemoved += del.removedCount;
              deletedAny = true;
            }
          }
        }
        if (deletedAny && !dryRun) coldStore.checkpoint();
        const vac = coldStore.vacuumIfBloated({ dryRun });
        if (vac.bytesSaved > 0) stats.orphanColdTurnsBytesSaved += vac.bytesSaved;
      } catch (error) {
        stats.warnings.push(`cold_orphan_gc:${sdir}:${error.code || error.message}`);
      } finally {
        if (!sharedCold) coldStore.close();
      }
    }
  }

  // Phase 4: Native Codex archived_sessions expiry via official thread/delete,
  // plus Phase 4b: Archived platform-neutral thread expiry (strict SummaryGate parity).
  // Build the complete map of lazily-attached backing Codex sub-thread IDs across
  // all stateDirs so Phase 4 never deletes a backing Codex sub-thread behind its
  // owning neutral thread's back.
  const attachedCodexToNeutral = new Map();
  let neutralStoreReadable = true;
  let activeNeutralStore = neutralThreadStore || null;
  if (!activeNeutralStore && resolvedState) {
    const storePath = neutralThreadStorePath(resolvedState);
    if (isSafeLocalPath(storePath, badMounts) && fs.existsSync(storePath)) {
      try {
        activeNeutralStore = new NeutralThreadStore(storePath);
      } catch (error) {
        neutralStoreReadable = false;
        stats.warnings.push(`neutral_store_read:${error.code || error.message}`);
      }
    }
  }
  for (const sdir of allStateDirs) {
    const storePath = neutralThreadStorePath(sdir);
    if (!isSafeLocalPath(storePath, badMounts) || !fs.existsSync(storePath)) continue;
    try {
      const store = (activeNeutralStore && path.resolve(activeNeutralStore.filePath || '') === path.resolve(storePath))
        ? activeNeutralStore
        : new NeutralThreadStore(storePath);
      for (const rec of store.records.values()) {
        if (rec?.codexThreadId) attachedCodexToNeutral.set(String(rec.codexThreadId), String(rec.id));
      }
    } catch (error) {
      neutralStoreReadable = false;
      stats.warnings.push(`neutral_store_scan:${error.code || error.message}`);
    }
  }

  // User-visible conversations always require a real SummaryGate receipt; the
  // remote ungated orphan fallback never applies here. Archived sub-agent helper
  // threads are enumerated via sourceKinds and allowed once SummaryGate has
  // advanced past their calendar day (or matched their own/parent receipt).
  const isSubAgentSource = (source) => {
    if (!source) return false;
    if (typeof source === 'string') return /^subagent/i.test(source);
    if (typeof source === 'object') return Boolean(source.subAgent || source.subagent);
    return false;
  };
  const extractSubAgentParentThreadId = (source) => {
    const sa = source && typeof source === 'object' ? (source.subAgent || source.subagent) : null;
    const pid = sa && typeof sa === 'object' ? (sa.thread_spawn?.parent_thread_id || sa.threadSpawn?.parentThreadId) : '';
    return typeof pid === 'string' && pid.trim() ? pid.trim() : '';
  };
  const parsedArchivedDays = Number(archivedSessionRetentionDays);
  const archivedCutoffSec = Number.isFinite(parsedArchivedDays) && parsedArchivedDays > 0
    ? nowSec - Math.max(1, parsedArchivedDays) * DAY_SEC
    : NaN;
  const maxArchivedDeletes = Math.max(1, Math.trunc(Number(maxArchivedDeletesPerRun) || DEFAULT_ARCHIVED_SESSION_MAX_DELETES));
  if (
    !referencesOnly
    && neutralStoreReadable
    && codexClient
    && typeof codexClient.request === 'function'
    && Number.isFinite(archivedCutoffSec)
    && gate.enabled
  ) {
    try {
      const rows = [];
      let cursor = null;
      let includeSourceKinds = true;
      for (let page = 0; page < 5; page += 1) {
        let listed;
        try {
          const reqParams = {
            archived: true,
            limit: 100,
            ...(includeSourceKinds ? { sourceKinds: ARCHIVED_THREAD_SOURCE_KINDS } : {}),
            ...(cursor ? { cursor } : {}),
          };
          listed = await codexClient.request('thread/list', reqParams);
        } catch (err) {
          if (includeSourceKinds && page === 0) {
            includeSourceKinds = false;
            listed = await codexClient.request('thread/list', { archived: true, limit: 100 });
          } else {
            throw err;
          }
        }
        const batch = Array.isArray(listed?.data) ? listed.data : (Array.isArray(listed?.threads) ? listed.threads : []);
        rows.push(...batch);
        cursor = typeof listed?.nextCursor === 'string' && listed.nextCursor ? listed.nextCursor : null;
        if (!cursor || batch.length === 0) break;
      }
      for (const row of rows) {
        if (stats.expiredArchivedThreadsRemoved >= maxArchivedDeletes) break;
        const tid = String(row?.id || '').trim();
        if (!tid || activeThreadIds.has(tid) || attachedCodexToNeutral.has(tid)) continue;
        const rawStatus = String(row?.status?.type || row?.status || '').toLowerCase().replace(/[\s_-]/g, '');
        if (['active', 'running', 'inprogress', 'working', 'progress'].includes(rawStatus)) continue;
        const updatedSec = parseAnyTsSec(row?.updatedAt ?? row?.updated_at ?? row?.createdAt ?? row?.created_at, NaN);
        if (!Number.isFinite(updatedSec) || updatedSec >= archivedCutoffSec) continue;
        // External-engine (AGY/DSH) content is summarized under other
        // agents; a codex receipt alone cannot authorize deleting it.
        if (resolvedState && /^[A-Za-z0-9_-]+$/.test(tid)) {
          if (fs.existsSync(path.join(resolvedState, 'external-turns', `${tid}.json`))) {
            stats.skippedUnsummarized += 1;
            continue;
          }
        }
        let allowed = gate.allowsTs(updatedSec, nowSec, { agent: 'codex', sessionId: tid });
        if (!allowed && isSubAgentSource(row?.source)) {
          const parentTid = extractSubAgentParentThreadId(row?.source);
          if (parentTid && gate.allowsTs(updatedSec, nowSec, { agent: 'codex', sessionId: parentTid })) {
            allowed = true;
          } else if (gate.maxCompletedDay && gate.maxCompletedDay > shanghaiDayString(updatedSec)) {
            allowed = true;
          }
        }
        if (!allowed) {
          stats.skippedUnsummarized += 1;
          continue;
        }
        if (dryRun) {
          stats.expiredArchivedThreadsRemoved += 1;
          continue;
        }
        try {
          await codexClient.request('thread/delete', { threadId: tid });
          let ledgerDel = null;
          if (externalBridge && typeof externalBridge.deleteLedger === 'function' && resolvedState) {
            ledgerDel = await externalBridge.deleteLedger(tid, resolvedState, null);
          }
          await purgeThreadArtifacts({
            threadId: tid,
            cwd: String(row?.cwd || ledgerDel?.cwd || ''),
            sandboxDir: null,
            attachmentPaths: ledgerDel?.attachmentPaths || [],
            codexHomes: cHomes,
            historyAssetsStore,
            submittedInputsStore,
            conversationsStore: null,
          });
          if (externalBridge && typeof externalBridge.finishLedgerDeletion === 'function' && resolvedState) {
            await externalBridge.finishLedgerDeletion(tid, resolvedState);
          }
          stats.expiredArchivedThreadsRemoved += 1;
        } catch (error) {
          stats.warnings.push(`archived_thread_delete:${tid}:${error.code || error.message}`);
        }
      }
    } catch (error) {
      stats.warnings.push(`archived_thread_list:${error.code || error.message}`);
    }
  }

  // Phase 4b: Archived platform-neutral thread expiry (with strict per-engine
  // SummaryGate verification and official Codex thread/delete for hybrid threads).
  if (
    !referencesOnly
    && neutralStoreReadable
    && activeNeutralStore
    && Number.isFinite(archivedCutoffSec)
    && gate.enabled
  ) {
    const archivedNeutral = activeNeutralStore.list({ archived: true, sortKey: 'updated_at', sortDirection: 'asc' }).data;
    for (const row of archivedNeutral) {
      if (stats.expiredArchivedThreadsRemoved >= maxArchivedDeletes) break;
      const tid = String(row?.id || '').trim();
      if (!tid || activeThreadIds.has(tid)) continue;
      const rec = activeNeutralStore.get(tid);
      if (!rec || !rec.archived) continue;
      const updatedSec = parseAnyTsSec(rec.updatedAt ?? rec.createdAt, NaN);
      if (!Number.isFinite(updatedSec) || updatedSec >= archivedCutoffSec) continue;

      let ledger = null;
      const ledgerPath = resolvedState && /^[A-Za-z0-9_-]+$/.test(tid)
        ? path.join(resolvedState, 'external-turns', `${tid}.json`)
        : '';
      if (ledgerPath && fs.existsSync(ledgerPath)) {
        try {
          ledger = JSON.parse(fs.readFileSync(ledgerPath, 'utf8'));
        } catch {
          stats.skippedUnsummarized += 1;
          continue;
        }
      }

      const hotTurns = Array.isArray(ledger?.externalTurns) ? ledger.externalTurns : [];
      let coldTurns = [];
      if (resolvedState) {
        const coldFile = path.join(resolvedState, 'cold-turns.sqlite');
        if (isSafeLocalPath(coldFile, badMounts) && fs.existsSync(coldFile)) {
          const sharedCold = externalBridge?.getColdArchive?.(resolvedState) || null;
          const coldStore = sharedCold || new ColdTurnArchive(resolvedState);
          try {
            coldTurns = coldStore.listTurnSummariesForThread(tid);
          } catch {
            stats.skippedUnsummarized += 1;
            continue;
          } finally {
            if (!sharedCold) coldStore.close();
          }
        }
      }
      const allExtTurns = [...coldTurns, ...hotTurns];
      const hasAttachedCodex = Boolean(rec.codexThreadId);
      let allowed = true;

      if (hasAttachedCodex) {
        if (!codexClient || typeof codexClient.request !== 'function') {
          allowed = false;
        } else if (!gate.allowsTs(updatedSec, nowSec, { agent: 'codex', sessionId: rec.codexThreadId })) {
          allowed = false;
        }
      }

      if (allowed && allExtTurns.length > 0) {
        // Group turn timestamps and session IDs per engine across both hot ledger
        // and cold archive so multi-day and multi-engine archived conversations
        // require complete MemoryBridge SummaryGate coverage before expiry.
        const engineGroups = new Map();
        for (const turn of allExtTurns) {
          const eng = String(turn?.engine || '').trim().toLowerCase();
          const key = (eng === 'agy' || eng === 'dsh') ? eng : 'other';
          if (!engineGroups.has(key)) {
            engineGroups.set(key, { sids: new Set(), dayMaxTsMap: new Map(), latestTsSec: 0 });
          }
          const grp = engineGroups.get(key);
          for (const k of ['sessionId', 'engineSessionId', 'nativeSessionId']) {
            if (typeof turn?.[k] === 'string' && turn[k].trim()) grp.sids.add(turn[k].trim());
          }
          const turnSec = parseAnyTsSec(turn?.completedAt ?? turn?.startedAt ?? turn?.createdAt, updatedSec);
          if (Number.isFinite(turnSec) && turnSec > 0) {
            const day = shanghaiDayString(turnSec);
            grp.dayMaxTsMap.set(day, Math.max(grp.dayMaxTsMap.get(day) || 0, turnSec));
            if (turnSec > grp.latestTsSec) grp.latestTsSec = turnSec;
          }
        }
        if (engineGroups.has('agy') && typeof ledger?.agySessionId === 'string' && ledger.agySessionId.trim()) {
          engineGroups.get('agy').sids.add(ledger.agySessionId.trim());
        }
        if (engineGroups.has('dsh') && typeof ledger?.dshSessionId === 'string' && ledger.dshSessionId.trim()) {
          engineGroups.get('dsh').sids.add(ledger.dshSessionId.trim());
        }

        for (const [eng, grp] of engineGroups.entries()) {
          if (eng === 'other' || grp.sids.size === 0 || grp.dayMaxTsMap.size === 0) {
            allowed = false;
            break;
          }
          // MemoryBridge canonical agent names: agy -> antigravity, dsh -> dsh
          // (accepting short engine id as secondary alias for synthetic unit fixtures).
          const agentNames = eng === 'agy'
            ? ['antigravity', 'agy']
            : ['dsh'];
          for (const sid of grp.sids) {
            const sidCandidates = eng === 'dsh'
              ? [...new Set([sid, sid.startsWith('session-') ? sid.slice(8) : `session-${sid}`])]
              : [sid];
            const covered = agentNames.some((agent) =>
              sidCandidates.some((cand) => gate.allowsDayMap(grp.dayMaxTsMap, grp.latestTsSec, { agent, sessionId: cand })),
            );
            if (!covered) {
              allowed = false;
              break;
            }
          }
          if (!allowed) break;
        }
      }

      if (!allowed) {
        stats.skippedUnsummarized += 1;
        continue;
      }

      if (dryRun) {
        stats.expiredArchivedThreadsRemoved += 1;
        stats.expiredArchivedNeutralThreadsRemoved += 1;
        continue;
      }

      try {
        if (hasAttachedCodex) {
          try {
            await codexClient.request('thread/delete', { threadId: rec.codexThreadId });
          } catch (delErr) {
            const msg = String(delErr?.message || delErr?.rpc?.message || '');
            if (!/no rollout found|not found|does not exist/i.test(msg)) throw delErr;
          }
        }
        activeNeutralStore.remove(tid);
        let ledgerDel = null;
        if (externalBridge && typeof externalBridge.deleteLedger === 'function' && resolvedState) {
          ledgerDel = await externalBridge.deleteLedger(tid, resolvedState, null);
        }
        await purgeThreadArtifacts({
          threadId: tid,
          extraThreadIds: hasAttachedCodex ? [rec.codexThreadId] : [],
          cwd: String(rec.cwd || ledgerDel?.cwd || ''),
          sandboxDir: null,
          attachmentPaths: ledgerDel?.attachmentPaths || [],
          codexHomes: cHomes,
          historyAssetsStore,
          submittedInputsStore,
          conversationsStore: null,
        });
        if (externalBridge && typeof externalBridge.finishLedgerDeletion === 'function' && resolvedState) {
          await externalBridge.finishLedgerDeletion(tid, resolvedState);
        }
        stats.expiredArchivedThreadsRemoved += 1;
        stats.expiredArchivedNeutralThreadsRemoved += 1;
      } catch (error) {
        stats.warnings.push(`archived_neutral_thread_delete:${tid}:${error.code || error.message}`);
      }
    }
  }

  if (resolvedState && !dryRun) {
    try {
      fs.mkdirSync(resolvedState, { recursive: true, mode: 0o700 });
      const reportPath = path.join(resolvedState, 'lifecycle-maintenance.json');
      const tmp = `${reportPath}.${process.pid}.${crypto.randomUUID().slice(0, 6)}.tmp`;
      fs.writeFileSync(tmp, `${JSON.stringify(stats, null, 2)}\n`, { mode: 0o600 });
      fs.renameSync(tmp, reportPath);
    } catch (error) { throw new Error('Lifecycle report could not be saved', { cause: error }); }
  }

  return stats;
}
