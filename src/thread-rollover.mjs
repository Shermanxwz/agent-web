import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { clipEnds, extractTurnConversationSummary, historyText, unfinished } from './handoff-context.mjs';
import { ColdTurnArchive } from './cold-turn-archive.mjs';

export const DEFAULT_ROLLOVER_RECOMMEND_BYTES = 32 * 1024 * 1024;
const MAX_ROLLOVER_LINKS = 2048;

// Give complete recent exchanges priority over the previous digest. Build
// backwards, then present the retained exchanges in chronological order.
export function buildRolloverCarryoverSummary({
  existingSummary = '', turns = [], maxChars = 6_000, maxRecentExchanges = 6,
} = {}) {
  const lines = [];
  const recent = Array.isArray(turns) ? turns : [];
  const limit = Math.max(0, Math.floor(maxChars));
  const header = count => `### 轮换前最近 ${count} 轮对话要点\n`;
  let size = 0;
  for (let i = recent.length - 1; i >= 0 && lines.length < Math.max(1, maxRecentExchanges); i--) {
    const turn = recent[i];
    if (!turn || turn.isAuthFlowTurn || turn.isLocalOnly) continue;
    const summary = extractTurnConversationSummary(turn, { userLimit: 350, agentLimit: 550, toolLimit: 160 });
    const { userText, toolText, agentText, errorText } = summary;
    if (!userText && !toolText && !agentText && !errorText) continue;
    const state = unfinished(turn) ? '未完成' : turn.status === 'failed' ? '失败' : turn.status === 'interrupted' ? '已中断' : '';
    const row = [
      `- 用户: ${userText || '(无)'}`,
      toolText && `  动作: ${toolText}`,
      agentText && `  ${state ? '输出' : '结论'}: ${agentText}`,
      (state || errorText) && `  状态: ${state || '报错'} ${errorText}`.trimEnd(),
    ].filter(Boolean).join('\n');
    const room = limit - size - header(lines.length + 1).length;
    if (row.length > room && lines.length) break;
    if (row.length > room) return clipEnds(row, limit);
    lines.unshift(row);
    size += row.length + 1;
  }
  const latest = lines.length ? header(lines.length) + lines.join('\n') : '';
  const prior = historyText(existingSummary);
  if (!prior) return latest;
  const label = '### 前序上下文摘要\n';
  const available = limit - label.length - (latest ? latest.length + 2 : 0);
  if (available <= 0) return latest || clipEnds(prior, limit, 0);
  return [label + clipEnds(prior, available, 0), latest].filter(Boolean).join('\n\n');
}

function sanitizeRolloverLink(threadId, raw) {
  const id = String(threadId || raw?.threadId || '').trim();
  if (!id || id.length > 200 || !raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const historyKey = typeof raw.historyKey === 'string' && raw.historyKey.trim() ? raw.historyKey.trim() : id;
  return {
    threadId: id,
    historyKey,
    rolledFromThreadId: typeof raw.rolledFromThreadId === 'string' && raw.rolledFromThreadId.trim() ? raw.rolledFromThreadId.trim() : null,
    rolledAt: Number.isFinite(Number(raw.rolledAt)) && Number(raw.rolledAt) > 0 ? Math.round(Number(raw.rolledAt)) : Date.now(),
    rolloverCount: Number.isInteger(raw.rolloverCount) && raw.rolloverCount > 0 ? raw.rolloverCount : 1,
  };
}

/**
 * Durable 0600 JSON mapping from current threadId to its archived rollover historyKey.
 * Preserves corrupt files fail-closed rather than silently resetting.
 */
export class RolloverLinkStore {
  constructor(file) {
    this.file = path.resolve(String(file));
    this.links = new Map();
    this.#load();
  }

  #load() {
    this.links.clear();
    try {
      const parsed = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      const rawMap = parsed?.links;
      if (!rawMap || typeof rawMap !== 'object' || Array.isArray(rawMap)) throw new Error('Invalid rollover links shape');
      for (const [tid, raw] of Object.entries(rawMap)) {
        const entry = sanitizeRolloverLink(tid, raw);
        if (entry) this.links.set(entry.threadId, entry);
      }
    } catch (error) {
      if (error?.code !== 'ENOENT') {
        throw new Error('Rollover link registry unreadable; preserving file for recovery', { cause: error });
      }
    }
  }

  #save() {
    const payload = { version: 1, links: Object.fromEntries(this.links) };
    fs.mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 });
    const tmp = `${this.file}.${crypto.randomUUID()}.tmp`;
    try {
      const fd = fs.openSync(tmp, 'wx', 0o600);
      try {
        fs.writeFileSync(fd, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
      fs.renameSync(tmp, this.file);
      try { fs.chmodSync(this.file, 0o600); } catch { /* ignore */ }
    } catch (error) {
      this.#load();
      throw error;
    } finally {
      try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch { /* ignore */ }
    }
  }

  get(threadId) {
    const id = String(threadId || '').trim();
    const entry = id ? this.links.get(id) : null;
    return entry ? structuredClone(entry) : null;
  }

  historyKey(threadId) {
    return this.get(threadId)?.historyKey || null;
  }

  link(newThreadId, { oldThreadId = '', historyKey = '', rolledAt = Date.now() } = {}) {
    const nextId = String(newThreadId || '').trim();
    const prevId = String(oldThreadId || '').trim();
    if (!nextId) throw new Error('Missing newThreadId for rollover link');
    const prev = prevId ? this.links.get(prevId) : null;
    const entry = sanitizeRolloverLink(nextId, {
      threadId: nextId,
      historyKey: historyKey || prev?.historyKey || prevId || nextId,
      rolledFromThreadId: prevId || null,
      rolledAt,
      rolloverCount: (prev?.rolloverCount || 0) + 1,
    });
    if (!entry) throw new Error('Invalid rollover link entry');
    if (prevId && prevId !== nextId) this.links.delete(prevId);
    while (!this.links.has(nextId) && this.links.size >= MAX_ROLLOVER_LINKS) {
      const oldest = this.links.keys().next().value;
      if (oldest) this.links.delete(oldest);
      else break;
    }
    this.links.set(nextId, entry);
    this.#save();
    return structuredClone(entry);
  }

  remove(threadId) {
    const id = String(threadId || '').trim();
    if (!id || !this.links.has(id)) return false;
    this.links.delete(id);
    this.#save();
    return true;
  }
}

function safeDirBytes(dirPath, maxFiles = 20_000) {
  let bytes = 0;
  let seen = 0;
  const visit = (dir) => {
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const ent of entries) {
      if (++seen > maxFiles) return;
      if (ent.isSymbolicLink()) continue;
      const full = path.join(dir, ent.name);
      let st;
      try { st = fs.lstatSync(full); } catch { continue; }
      if (st.isDirectory()) visit(full);
      else if (st.isFile()) bytes += st.size;
    }
  };
  visit(dirPath);
  return bytes;
}

function findRolloutSize(codexHomes, threadId) {
  let bytes = 0;
  const suffix = `-${threadId}.jsonl`;
  for (const ch of codexHomes || []) {
    if (!ch) continue;
    for (const sub of ['sessions', 'archived_sessions']) {
      const root = path.join(path.resolve(String(ch)), sub);
      const stack = [root];
      let visited = 0;
      while (stack.length && visited < 5_000) {
        const cur = stack.pop();
        let entries;
        try { entries = fs.readdirSync(cur, { withFileTypes: true }); } catch { continue; }
        for (const ent of entries) {
          if (++visited > 5_000) break;
          if (ent.isSymbolicLink()) continue;
          const full = path.join(cur, ent.name);
          if (ent.isDirectory()) stack.push(full);
          else if (ent.isFile() && ent.name.endsWith(suffix)) {
            try { bytes += fs.lstatSync(full).size; } catch { /* ignore */ }
          }
        }
      }
    }
  }
  return bytes;
}

/**
 * Compute on-disk footprint for a single thread across hot ledger, cold archive,
 * native Codex rollout, and referenced AGY / DSH artifacts.
 */
export function measureThreadFootprint({
  threadId,
  codexThreadId = null,
  stateDir,
  ledger = null,
  codexHomes = [],
  geminiHomes = [],
  dshHomes = [],
  coldArchive = null,
  recommendBytes = DEFAULT_ROLLOVER_RECOMMEND_BYTES,
} = {}) {
  const tid = String(threadId || '').trim();
  const attachedCodexTid = typeof codexThreadId === 'string' && codexThreadId.trim() && codexThreadId.trim() !== tid
    ? codexThreadId.trim()
    : '';
  const sdir = path.resolve(String(stateDir || ''));
  let ledgerBytes = 0;
  const ledgerFile = path.join(sdir, 'external-turns', `${tid}.json`);
  try {
    const st = fs.lstatSync(ledgerFile);
    if (st.isFile()) ledgerBytes = st.size;
  } catch { /* absent */ }

  let coldStats = { count: 0, rawBytes: 0, gzBytes: 0 };
  const ownedCold = !coldArchive;
  const cold = coldArchive || new ColdTurnArchive(sdir);
  try {
    coldStats = cold.statsForThread(tid);
  } catch { /* ignore */ } finally {
    if (ownedCold) cold.close();
  }

  const rolloutBytes = findRolloutSize(codexHomes, tid)
    + (attachedCodexTid ? findRolloutSize(codexHomes, attachedCodexTid) : 0);

  const agySids = new Set();
  const dshSids = new Set();
  if (ledger && typeof ledger === 'object') {
    if (typeof ledger.agySessionId === 'string' && ledger.agySessionId) agySids.add(ledger.agySessionId);
    if (typeof ledger.dshSessionId === 'string' && ledger.dshSessionId) dshSids.add(ledger.dshSessionId);
    for (const turn of Array.isArray(ledger.externalTurns) ? ledger.externalTurns : []) {
      const bucket = turn?.engine === 'agy' ? agySids : (turn?.engine === 'dsh' ? dshSids : null);
      if (!bucket) continue;
      for (const k of ['sessionId', 'engineSessionId', 'nativeSessionId']) {
        if (typeof turn[k] === 'string' && turn[k].trim()) bucket.add(turn[k].trim());
      }
    }
  }

  let agyBrainBytes = 0;
  let agyDbBytes = 0;
  for (const gh of geminiHomes || []) {
    if (!gh) continue;
    const base = path.join(path.resolve(String(gh)), 'antigravity-cli');
    for (const sid of agySids) {
      agyBrainBytes += safeDirBytes(path.join(base, 'brain', sid));
      for (const sfx of ['', '-wal', '-shm']) {
        try {
          const st = fs.lstatSync(path.join(base, 'conversations', `${sid}.db${sfx}`));
          if (st.isFile()) agyDbBytes += st.size;
        } catch { /* ignore */ }
      }
    }
  }

  let dshBytes = 0;
  for (const dh of dshHomes || []) {
    if (!dh || !dshSids.size) continue;
    const sroot = path.join(path.resolve(String(dh)), 'sessions');
    let nsEntries;
    try { nsEntries = fs.readdirSync(sroot, { withFileTypes: true }); } catch { continue; }
    for (const ns of nsEntries) {
      if (!ns.isDirectory() || ns.isSymbolicLink()) continue;
      for (const sid of dshSids) {
        for (const cand of [sid, sid.startsWith('session-') ? sid.slice(8) : `session-${sid}`]) {
          const target = path.join(sroot, ns.name, cand);
          if (fs.existsSync(target)) dshBytes += safeDirBytes(target);
        }
      }
    }
  }

  const totalBytes = ledgerBytes + coldStats.gzBytes + rolloutBytes + agyBrainBytes + agyDbBytes + dshBytes;
  return {
    threadId: tid,
    totalBytes,
    ledgerBytes,
    coldBytes: coldStats.gzBytes,
    coldRawBytes: coldStats.rawBytes,
    coldTurnCount: coldStats.count,
    rolloutBytes,
    agyBrainBytes,
    agyDbBytes,
    dshBytes,
    recommendRollover: totalBytes >= recommendBytes,
    recommendThresholdBytes: recommendBytes,
  };
}
