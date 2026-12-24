import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { pipeline } from 'node:stream/promises';
import { json, secureHeaders } from './security.mjs';
import { ATTACHMENT_RETENTION_MS } from './attachment-maintenance.mjs';
import { isSafeLocalPath, loadForbiddenMounts } from './lifecycle-maintenance.mjs';
import { linkedDeliveries } from '../public/markdown-render.js';
import { fileType, splitUploadFooter, uploadRef } from '../public/conversation-file-refs.js';

export const UNREGISTERED_OUTPUT_RETENTION_DAYS = 14;
export const UNREGISTERED_OUTPUT_RETENTION_MS = UNREGISTERED_OUTPUT_RETENTION_DAYS * 24 * 60 * 60 * 1000;

const HASH = /^[a-f0-9]{64}$/;
const KEEP_MARKERS = new Set(['.keep', '.log-cleanup.keep']);
const IN_FLIGHT_RE = /\.(?:lock|tmp|part|crdownload)$/i;
const digest = value => createHash('sha256').update(value).digest('hex');
const within = (root, file) => file.startsWith(root + path.sep);
const identity = stat => [stat.dev,stat.ino,stat.size,stat.mtimeNs,stat.ctimeNs].join(':');
const regular = stat => stat.isFile() && stat.nlink === 1n;
const missing = e => ['ENOENT','ENOTDIR','ELOOP'].includes(e.code);
function parseEpochMs(value) {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    return value < 1e12 ? Math.trunc(value * 1000) : Math.trunc(value);
  }
  if (typeof value === 'string' && value.trim()) {
    const num = Number(value);
    if (Number.isFinite(num) && num > 0) return num < 1e12 ? Math.trunc(num * 1000) : Math.trunc(num);
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  return 0;
}

// Resolve individual published files on the local OS filesystem only.
function safeFile(file, outputDir, isOutput, mounts) {
  if (!mounts || mounts.unavailable || file !== path.resolve(file)) return false;
  if (!isOutput) return Boolean(uploadRef(file)) && isSafeLocalPath(file, mounts);
  if (!within(outputDir, file)) return false;
  if (outputDir === '/mnt/data') {
    mounts = { ...mounts, prefixes: mounts.prefixes.filter(prefix => prefix !== '/mnt/') };
  }
  return isSafeLocalPath(file, mounts);
}

function byteRange(header, size) {
  if (!header) return { start: 0, end: size - 1 };
  const match = /^bytes=(\d*)-(\d*)$/.exec(header);
  if (!match || !size || !(match[1] || match[2])) return null;
  const start = match[1] ? Number(match[1]) : Math.max(0, size - Number(match[2]));
  const end = match[1] && match[2] ? Math.min(size - 1, Number(match[2])) : size - 1;
  return start <= end && start < size ? { start, end } : null;
}

// The HTTP handler only accepts opaque digests. Its source of truth is the
// authenticated upload or the specific items returned by the conversation
// runtime, never a path from a preview request. Store metadata, not file copies.
export class ConversationFiles {
  constructor(stateDir, { outputDir = '/mnt/data', now = Date.now, mounts = loadForbiddenMounts } = {}) {
    this.stateDir = stateDir;
    this.outputDir = path.resolve(outputDir);
    this.now = now;
    this.mounts = mounts;
    this.starts = new Map();
  }

  forgetRemovedUploads(workspace, files = []) {
    if (!this.store && !fs.existsSync(path.join(this.stateDir, 'conversation-files.sqlite'))) return;
    const prefix = workspace ? path.join(path.resolve(workspace), '.cweb-uploads') + path.sep : null;
    const drop = this.db.prepare("DELETE FROM files WHERE file=? AND source='upload'");
    if (prefix) this.db.prepare("DELETE FROM files WHERE source='upload' AND instr(file,?)=1").run(prefix);
    const mounts = this.mounts();
    for (const file of files) if (uploadRef(file) && isSafeLocalPath(file, mounts) && !fs.existsSync(file)) drop.run(file);
  }

  get db() {
    if (this.store) return this.store;
    const file = path.join(this.stateDir, 'conversation-files.sqlite');
    if (!isSafeLocalPath(file, this.mounts())) throw new Error('Unsafe conversation file index');
    fs.mkdirSync(this.stateDir, { recursive: true, mode: 0o700 });
    const db = new DatabaseSync(file);
    fs.chmodSync(file, 0o600);
    db.exec('CREATE TABLE IF NOT EXISTS files (scope TEXT, id TEXT, file TEXT, name TEXT, source TEXT, stamp TEXT, expires INTEGER, owned INTEGER, PRIMARY KEY(scope,id)); CREATE INDEX IF NOT EXISTS files_expiry ON files(expires)');
    this.get = db.prepare('SELECT * FROM files WHERE scope=? AND id=?');
    this.insert = db.prepare('INSERT OR REPLACE INTO files VALUES(?,?,?,?,?,?,?,?)');
    this.store = db;
    return db;
  }

  close() { this.store?.close(); this.store = null; }

  register(ref, scope, { uploaded = false, turnStart = 0, mounts = this.mounts() } = {}) {
    if (!ref) return;
    const output = ref.source === 'output';
    // Collections do not share the host sandbox output directory.
    if (output && scope.id) return;
    const file = output ? path.join(this.outputDir, ref.path.slice('/mnt/data/'.length)) : ref.path;
    if (!output && !scope.allows(ref.workspace)) return;
    if (!safeFile(file, this.outputDir, output, mounts)) return;
    let stat;
    try { stat = fs.lstatSync(file, { bigint: true }); }
    catch (e) { if (missing(e)) return; throw e; }
    if (!regular(stat) || (output && stat.dev !== fs.statSync('/', { bigint:true }).dev)) return;
    const id = digest(ref.path), stamp = identity(stat), now = this.now();
    // Collection files are owned by their collection. Only retire their index
    // entries, which the next authenticated history read can reconstruct.
    const expires = (scope.id ? now : Math.min(now, Number(stat.mtimeMs))) + ATTACHMENT_RETENTION_MS;
    if (expires <= now) return;
    // A history read cannot make an existing file eligible for deletion.
    // Only a live, explicit sandbox delivery created during this turn can.
    const owned = !scope.id && (output
      ? ref.temporary && turnStart > 0 && Number(stat.birthtimeMs) >= turnStart && Number(stat.birthtimeMs) <= now
      : uploaded);
    void this.db;
    const old = this.get.get(scope.id, id);
    if (old?.stamp === stamp && (!owned || old.owned) && (!scope.id || old.expires > now + ATTACHMENT_RETENTION_MS / 2)) return id;
    if (old && old.stamp !== stamp && !uploaded && !owned) return;
    this.insert.run(scope.id, id, file, ref.name, ref.source, stamp, expires, Number(Boolean(owned)));
    return id;
  }

  upload(file, scope) {
    return this.register(uploadRef(file), scope, { uploaded:true });
  }

  observe(items, scope, turnStart = 0) {
    let mounts;
    const seen = new Set();
    for (const item of items) {
      let refs;
      if (item?.type === 'agentMessage') refs = linkedDeliveries(item.text);
      else if (item?.type === 'userMessage' && Array.isArray(item.content)) {
        const text = item.content.map(part => typeof part === 'string' ? part : part?.text).filter(Boolean).join('\n');
        refs = splitUploadFooter(text).files;
      } else continue;
      for (const ref of refs) {
        if (seen.has(ref.path)) continue;
        if (seen.size >= 128) return;
        seen.add(ref.path);
        this.register(ref, scope, { turnStart, mounts: mounts ??= this.mounts() });
      }
    }
  }

  history(result, scope) {
    const entries = result?.data || result?.thread?.turns || result?.items || [result?.item || result?.turn];
    if (Array.isArray(entries)) this.observe(entries.flatMap(row => row?.items || row?.item || row), scope);
  }

  notification({ method, params }, scope) {
    const turn = params?.turn;
    const id = params?.turnId || turn?.id;
    const key = JSON.stringify([scope.id, params?.threadId, id]);
    if (method === 'turn/started' && id) {
      if (this.starts.size >= 256) this.starts.delete(this.starts.keys().next().value);
      this.starts.set(key, this.now());
    } else if (method === 'item/completed') {
      const start = this.starts.get(key) || parseEpochMs(params?.turnStartedAt || turn?.startedAt);
      this.observe([params?.item], scope, start);
    } else if (method === 'turn/completed') {
      const start = this.starts.get(key) || parseEpochMs(turn?.startedAt || turn?.createdAt || params?.turnStartedAt);
      this.starts.delete(key);
      this.observe(turn?.items || [], scope, start);
    }
  }

  async serve(req, res, id, scope, download = false) {
    const fail = (status, error) => json(res, status, { error });
    if (!['GET','HEAD'].includes(req.method)) return fail(405, 'METHOD_NOT_ALLOWED');
    if (!HASH.test(id)) return fail(404, 'FILE_NOT_FOUND');
    void this.db;
    const row = this.get.get(scope.id, id);
    if (!row || (row.source === 'output' && scope.id)) return fail(404, 'FILE_NOT_FOUND');
    if (!row.scope && row.expires <= this.now()) return fail(410, 'FILE_EXPIRED');
    if (row.source === 'upload' && !scope.allows(uploadRef(row.file)?.workspace)) return fail(404, 'FILE_NOT_FOUND');
    const output = row.source === 'output';
    if (!safeFile(row.file, this.outputDir, output, this.mounts())) return fail(404, 'FILE_NOT_FOUND');
    let handle;
    try {
      const before = await fs.promises.lstat(row.file, { bigint:true });
      if (!regular(before) || identity(before) !== row.stamp) return fail(410, 'FILE_CHANGED');
      handle = await fs.promises.open(row.file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
      const stat = await handle.stat({ bigint:true });
      if (!regular(stat) || identity(stat) !== row.stamp) return fail(410, 'FILE_CHANGED');
      const size = Number(stat.size);
      const { kind, mime } = fileType(row.name);
      const disposition = download || kind === 'file' ? 'attachment' : 'inline';
      const filename = encodeURIComponent(row.name).replace(/['()*]/g, c => '%' + c.charCodeAt(0).toString(16));
      const headers = secureHeaders({
        'Content-Type': kind === 'text' ? 'text/plain; charset=utf-8' : mime,
        'Content-Disposition': disposition + "; filename*=UTF-8''" + filename,
        'Content-Security-Policy': "default-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'self'",
        'X-Frame-Options': 'SAMEORIGIN', 'Accept-Ranges': 'bytes',
        'Cache-Control': 'private, no-store',
        ...(!row.scope ? { 'X-Cweb-Expires': String(row.expires) } : {}),
      });
      const range = byteRange(req.headers.range, size);
      if (!range) {
        res.writeHead(416, secureHeaders({ 'Content-Range': 'bytes */' + size }));
        return res.end();
      }
      const { start, end } = range;
      headers['Content-Length'] = end - start + 1;
      if (req.headers.range) headers['Content-Range'] = 'bytes ' + start + '-' + end + '/' + size;
      res.writeHead(req.headers.range ? 206 : 200, headers);
      if (req.method === 'HEAD' || !size) return res.end();
      await pipeline(handle.createReadStream({ start, end }), res);
    } catch (e) {
      if (res.headersSent || res.destroyed) { res.destroy(); return; }
      if (missing(e) || e.code === 'EACCES') return fail(404, 'FILE_NOT_FOUND');
      throw e;
    } finally { await handle?.close(); }
  }

  removeOutput(row, mounts) {
    if (mounts.mountPoints?.some(root => row.file === root || within(root, row.file))) {
      throw Object.assign(new Error('Output is on a mount'), { code: 'MOUNT_UNAVAILABLE' });
    }
    if (!safeFile(row.file, this.outputDir, true, mounts)) return false;
    try {
      for (let dir = path.dirname(row.file); ; dir = path.dirname(dir)) {
        for (const marker of KEEP_MARKERS) {
          try { fs.lstatSync(path.join(dir, marker)); return false; }
          catch (error) { if (!missing(error)) throw error; }
        }
        if (dir === this.outputDir) break;
      }
      const stat = fs.lstatSync(row.file, { bigint:true });
      if (!regular(stat) || stat.dev !== fs.statSync('/', { bigint:true }).dev || identity(stat) !== row.stamp) return false;
      fs.unlinkSync(row.file);
      return true;
    } catch (error) {
      if (missing(error)) return false;
      throw error;
    }
  }

  async prune({ removeUploadImages } = {}) {
    const now = this.now(), mounts = this.mounts();
    if (!mounts || mounts.unavailable) throw new Error('Cannot verify local conversation file mounts');
    const limit = 512;
    const expired = this.db.prepare('SELECT rowid,* FROM files WHERE expires <= ? AND rowid > ? ORDER BY rowid LIMIT ?')
      .all(now, this.cursor || 0, limit);
    // Resume past failed entries on large sweeps and retry them next cycle.
    this.cursor = expired.length === limit ? expired.at(-1).rowid : 0;
    const images = [], done = [], failed = [];
    let removed = 0, forgotten = 0;
    for (const row of expired) {
      try {
        if (row.owned && !row.scope && row.source === 'output') {
          if (this.removeOutput(row, mounts)) removed++;
        } else if (row.owned && !row.scope && row.source === 'upload' && fileType(row.name).kind === 'image') {
          images.push(row);
          continue;
        }
        done.push(row);
      } catch (error) { failed.push(error); }
    }
    if (images.length) {
      try {
        // The existing upload sweeper owns the originals and staging files.
        await removeUploadImages(images.map(row => row.file));
        done.push(...images);
      } catch (error) { failed.push(error); }
    }
    if (done.length) {
      const drop = this.db.prepare('DELETE FROM files WHERE scope=? AND id=? AND stamp=?');
      this.db.exec('BEGIN');
      try {
        for (const row of done) forgotten += Number(drop.run(row.scope, row.id, row.stamp).changes);
        this.db.exec('COMMIT');
      } catch (error) {
        this.db.exec('ROLLBACK');
        throw error;
      }
    }
    if (failed.length) throw new AggregateError(failed, 'Conversation file cleanup incomplete');
    return { removed, forgotten };
  }

  // Hands-off safety net for /mnt/data: removes unregistered files, legacy
  // owned=0 leftovers, and fully-expired subdirectories after 14 days while
  // staying strictly on the local OS root filesystem and respecting .keep.
  pruneUnregisteredOutputs({ maxAgeMs = UNREGISTERED_OUTPUT_RETENTION_MS } = {}) {
    const now = this.now(), mounts = this.mounts();
    if (!mounts || mounts.unavailable) throw new Error('Cannot verify local conversation file mounts');
    if (mounts.mountPoints?.some(mp => mp === this.outputDir || within(this.outputDir, mp))) {
      throw Object.assign(new Error('Output directory contains or is a mount'), { code: 'MOUNT_UNAVAILABLE' });
    }
    const adjustedMounts = this.outputDir === '/mnt/data'
      ? { ...mounts, prefixes: mounts.prefixes.filter(prefix => prefix !== '/mnt/') }
      : mounts;
    if (!isSafeLocalPath(this.outputDir, adjustedMounts)) return { removedFiles: 0, removedDirs: 0, forgotten: 0 };
    let rootStat;
    try { rootStat = fs.lstatSync(this.outputDir, { bigint: true }); }
    catch (error) { if (missing(error)) return { removedFiles: 0, removedDirs: 0, forgotten: 0 }; throw error; }
    const osDev = fs.statSync('/', { bigint: true }).dev;
    if (!rootStat.isDirectory() || rootStat.isSymbolicLink() || rootStat.dev !== osDev) {
      return { removedFiles: 0, removedDirs: 0, forgotten: 0 };
    }
    const cutoff = now - Math.max(60_000, Number(maxAgeMs) || UNREGISTERED_OUTPUT_RETENTION_MS);
    let remaining = 20_000;
    // Resume at the first unvisited entry. Re-read all ancestor directories
    // and guards each time, even if the previous cursor no longer exists.
    const cursor = this.outputCursor || [];
    this.outputCursor = null;
    const removedPaths = [];
    let removedFiles = 0, removedDirs = 0;

    const sweepDir = (dir, depth, resume) => {
      if (depth > 16 || this.outputCursor) return false;
      let entries;
      try { entries = fs.readdirSync(dir, { withFileTypes: true }); }
      catch (error) { if (missing(error)) return false; throw error; }
      if (entries.some(e => KEEP_MARKERS.has(e.name))) return false;
      entries.sort((a,b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
      let allCleared = true;
      for (const entry of entries) {
        const name = entry.name;
        if (resume && depth < cursor.length && name < cursor[depth]) { allCleared = false; continue; }
        if (this.outputCursor) return false;
        if (remaining-- <= 0) {
          this.outputCursor = path.relative(this.outputDir, path.join(dir, name)).split(path.sep);
          return false;
        }
        if (KEEP_MARKERS.has(name) || name === 'LOCK' || IN_FLIGHT_RE.test(name)) { allCleared = false; continue; }
        const full = path.join(dir, name);
        if (mounts.mountPoints?.some(mp => mp === full || within(full, mp))) { allCleared = false; continue; }
        let st;
        try { st = fs.lstatSync(full, { bigint: true }); }
        catch (error) { if (missing(error)) continue; throw error; }
        if (st.isSymbolicLink() || st.dev !== osDev) { allCleared = false; continue; }
        if (st.isDirectory()) {
          const dirAged = Number(st.mtimeMs) <= cutoff;
          const beforeRemoved = removedFiles;
          const childAllCleared = sweepDir(full, depth + 1, resume && depth < cursor.length && name === cursor[depth]);
          if (childAllCleared) {
            try {
              const remaining = fs.readdirSync(full);
              if (remaining.length === 0 && (dirAged || removedFiles > beforeRemoved)) {
                fs.rmdirSync(full);
                removedDirs++;
                continue;
              }
            } catch (error) { if (missing(error)) continue; }
          }
          allCleared = false;
        } else if (regular(st) && Number(st.mtimeMs) <= cutoff) {
          try {
            const verify = fs.lstatSync(full, { bigint: true });
            if (!regular(verify) || verify.dev !== osDev || identity(verify) !== identity(st)) {
              allCleared = false; continue;
            }
            fs.unlinkSync(full);
            removedFiles++;
            removedPaths.push(full);
          } catch (error) { if (!missing(error)) throw error; }
        } else {
          allCleared = false;
        }
      }
      return allCleared;
    };

    sweepDir(this.outputDir, 0, cursor.length > 0);

    let forgotten = 0;
    if (removedPaths.length) {
      void this.db;
      const dropByFile = this.db.prepare("DELETE FROM files WHERE scope='' AND source='output' AND file=?");
      this.db.exec('BEGIN');
      try {
        for (const file of removedPaths) forgotten += Number(dropByFile.run(file).changes);
        this.db.exec('COMMIT');
      } catch (error) {
        this.db.exec('ROLLBACK');
        throw error;
      }
    }
    return { removedFiles, removedDirs, forgotten };
  }
}
