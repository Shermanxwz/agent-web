import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { isSafeLocalPath, loadForbiddenMounts } from './lifecycle-maintenance.mjs';

// Only schema generation owns a directory. Atomic writes, including the three
// monitor caches, can leave files but must never authorize a recursive removal.
const SCHEMA_SWAP = /^(schema-(?:stable|experimental))\.\d+\.(?:[a-f0-9]{6}|[a-f0-9]{12})\.(tmp|bak)$/;
const ATOMIC_WRITE = /^(?:model-settings\.json|gcloud-usage\.json|deepseek-balance\.json)\.[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}\.tmp$/;
const OTHER_WRITE = /^(?:neutral-threads\.json\.\d+\.[a-f0-9]{8}|rate-limits\.json\.\d+)\.tmp$/;
const SESSION_UUID_RE = /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/i;

function localStat(file, mounts) {
  if (!isSafeLocalPath(file, mounts)) throw new Error('Unsafe state path');
  try { return fs.lstatSync(file); }
  catch (error) { if (error.code !== 'ENOENT') throw error; return null; }
}

function sameFile(a, b) {
  return b?.isFile() && b.nlink === 1 && a.dev === b.dev && a.ino === b.ino &&
    a.ctimeMs === b.ctimeMs && a.mtimeMs === b.mtimeMs && a.size === b.size;
}

// Preflight the entire swap before touching it. A generated schema contains
// only JSON/TypeScript. Keep the backup if publication was interrupted.
function schemaPlan(root, swap, match, device, cutoff, mounts) {
  if (match[2] === 'bak') {
    for (const name of ['_cweb-schema-manifest.json', 'ClientRequest.json']) {
      if (!localStat(path.join(root, match[1], name), mounts)?.isFile()) return [];
    }
  }
  const plan = [];
  const deadline = Date.now() + 2000;
  function visit(file, depth) {
    if (depth > 4 || plan.length >= 8192 || Date.now() > deadline) throw new Error('Schema scan limit');
    const stat = localStat(file, mounts);
    if (!stat || stat.dev !== device || stat.mtimeMs > cutoff) return false;
    if (stat.isDirectory()) {
      if (depth && !/^(?:serde_json|v\d+)$/.test(path.basename(file))) return false;
      for (const name of fs.readdirSync(file)) {
        if (!visit(path.join(file, name), depth + 1)) return false;
      }
    } else if (!stat.isFile() || stat.nlink !== 1 || !/\.(json|ts)$/.test(file)) {
      return false;
    }
    plan.push({ file, stat });
    return true;
  }
  return visit(swap, 0) ? plan : [];
}

export function pruneStateArtifacts(dir, {
  now = Date.now(), maxAgeMs = 60 * 60 * 1000, dryRun = false, forbiddenMounts = loadForbiddenMounts(),
} = {}) {
  const root = path.resolve(dir);
  const result = { scanned: false, removed: [], fileErrors: 0 };
  const cutoff = now - maxAgeMs;
  let parent, entries;
  try {
    if (['/', '/root', '/home', '/tmp', '/var', '/opt'].includes(root)) throw new Error('Invalid state root');
    if (!Number.isFinite(cutoff) || maxAgeMs < 0) throw new Error('Invalid state cutoff');
    parent = localStat(root, forbiddenMounts);
    if (!parent?.isDirectory()) return result;
    entries = fs.readdirSync(root);
  } catch { result.fileErrors++; return result; }
  result.scanned = true;
  for (const name of entries) {
    const swap = SCHEMA_SWAP.exec(name);
    if (!swap && !ATOMIC_WRITE.test(name) && !OTHER_WRITE.test(name)) continue;
    try {
      const file = path.join(root, name);
      const stat = localStat(file, forbiddenMounts);
      if (!stat || stat.dev !== parent.dev || stat.mtimeMs > cutoff) continue;
      if (swap ? !stat.isDirectory() : !stat.isFile() || stat.nlink !== 1) {
        result.fileErrors++;
        continue;
      }
      const plan = swap ? schemaPlan(root, file, swap, parent.dev, cutoff, forbiddenMounts) : [{ file, stat }];
      if (!plan.length) continue;
      if (!dryRun) {
        const current = loadForbiddenMounts();
        for (const item of plan) {
          const next = localStat(item.file, current);
          if (item.stat.isDirectory()) {
            if (!next?.isDirectory() || next.dev !== item.stat.dev || next.ino !== item.stat.ino) throw new Error('Schema changed');
            fs.rmdirSync(item.file);
          } else {
            if (!sameFile(item.stat, next)) throw new Error('State artifact changed');
            fs.unlinkSync(item.file);
          }
        }
      }
      result.removed.push(name);
    } catch (error) {
      if (error.code !== 'ENOENT') result.fileErrors++;
    }
  }
  return result;
}

/**
 * Collect known thread IDs across Codex session rollouts, neutral thread stores,
 * and external-turn ledgers so stale model-settings entries can
 * be pruned conservatively without touching live or archived conversations.
 */
export function collectKnownThreadIds({ stateDirs = [], codexHomes = [], extraThreadIds = [], forbiddenMounts = loadForbiddenMounts() } = {}) {
  const ids = new Set();
  for (const id of extraThreadIds || []) {
    const clean = String(id || '').trim();
    if (clean) ids.add(clean);
  }
  let complete = true;
  for (const rawDir of stateDirs || []) {
    if (!rawDir) continue;
    const sdir = path.resolve(String(rawDir));
    const ledgersDir = path.join(sdir, 'external-turns');
    try {
      if (localStat(ledgersDir, forbiddenMounts)) {
        for (const ent of fs.readdirSync(ledgersDir, { withFileTypes: true })) {
          if (!ent.name.endsWith('.json')) continue;
          if (!ent.isFile()) { complete = false; continue; }
          ids.add(ent.name.slice(0, -5));
        }
      }
    } catch { complete = false; }
    const neutralFile = path.join(sdir, 'neutral-threads.json');
    try {
      const stat = localStat(neutralFile, forbiddenMounts);
      if (stat) {
        if (!stat.isFile() || stat.nlink !== 1) { complete = false; continue; }
        const parsed = JSON.parse(fs.readFileSync(neutralFile, 'utf8'));
        // The live store serializes a map keyed by neutral ID. Older exports
        // may be lists. An unknown shape must never signal an empty workspace.
        const threads = Array.isArray(parsed) ? parsed : parsed?.threads;
        if (!threads || typeof threads !== 'object') { complete = false; continue; }
        for (const rec of Object.values(threads)) {
          if (typeof rec?.id !== 'string' || !rec.id.trim()) { complete = false; continue; }
          ids.add(rec.id.trim());
          if (typeof rec.codexThreadId === 'string' && rec.codexThreadId.trim()) ids.add(rec.codexThreadId.trim());
        }
      }
    } catch { complete = false; }
  }
  for (const rawHome of codexHomes || []) {
    if (!rawHome) continue;
    const chome = path.resolve(String(rawHome));
    for (const sub of ['sessions', 'archived_sessions']) {
      const root = path.join(chome, sub);
      try {
        if (!localStat(root, forbiddenMounts)) continue;
        const stack = [{ dir: root, depth: 0 }];
        while (stack.length > 0) {
          const { dir: cur, depth } = stack.pop();
          for (const ent of fs.readdirSync(cur, { withFileTypes: true })) {
            if (ent.isSymbolicLink()) { complete = false; continue; }
            if (ent.isDirectory()) {
              const sub = path.join(cur, ent.name);
              if (depth >= 5 || !isSafeLocalPath(sub, forbiddenMounts)) { complete = false; continue; }
              stack.push({ dir: sub, depth: depth + 1 });
            } else if (ent.isFile() && ent.name.endsWith('.jsonl')) {
              const m = SESSION_UUID_RE.exec(ent.name);
              if (m) ids.add(m[1]);
            }
          }
        }
      } catch { complete = false; }
    }
  }
  return { complete, ids };
}
