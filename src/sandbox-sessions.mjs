import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  cleanRelayedUserText,
  resolveMemoryBridgeSpoolDir,
  writeLocalSpoolMemory,
} from './memorybridge-spool.mjs';

export const DEFAULT_SANDBOX_IDLE_MS = 24 * 60 * 60 * 1000;
export const DEFAULT_SANDBOX_SUMMARY_MODEL = 'qwen3:4b-instruct';
export const DEFAULT_SANDBOX_OLLAMA_URL = 'http://127.0.0.1:11434/api/chat';

export async function readSandboxNativeContext(codex, threadId) {
  const result = await codex.request('thread/read', { threadId, includeTurns: false });
  const thread = result?.thread || result;
  if (!thread?.id) throw new Error('Missing native thread metadata');
  const turns = [], seen = new Set(); let cursor, chars = 0;
  do {
    const page = await codex.request('thread/turns/list', { threadId, itemsView: 'summary', sortDirection: 'asc', limit: 10, ...(cursor ? { cursor } : {}) }).catch(error => {
      if (!turns.length && !cursor && /not materialized yet|before first user message/i.test(error?.message || '')) return {data:[],nextCursor:null};
      throw error;
    });
    if (!Array.isArray(page?.data)) throw new Error('Missing native history page; keeping sandbox');
    for (const turn of page.data) {
      const items = (turn.items || []).filter(item => ['userMessage', 'agentMessage'].includes(item.type))
        .map(item => ({ id: item.id, type: item.type, phase: item.phase, text: item.type === 'userMessage' ? itemUserText(item) : itemAgentText(item) }));
      chars += items.reduce((n, item) => n + item.text.length, 0);
      if (chars > 2_000_000 || turns.length >= 20_000) throw new Error('Sandbox dialogue exceeds bounded summary budget; keeping original');
      turns.push({ id: turn.id, startedAt: turn.startedAt, status: turn.status, itemsView: turn.itemsView, items });
    }
    cursor = page.nextCursor;
    if (cursor && seen.has(JSON.stringify(cursor))) throw new Error('Native history cursor did not advance');
    if (cursor) seen.add(JSON.stringify(cursor));
  } while (cursor);
  return { ...thread, turns };
}

const MAX_SANDBOX_SESSIONS = 512;
const MAX_TRACKED_ATTACHMENTS = 128;
const MAX_DIALOGUE_CHARS = 12_000;
const TOUCH_DISK_THROTTLE_MS = 5_000;

const PRIVATE_KEY_RE = /-----BEGIN [^-]*PRIVATE KEY-----[\s\S]*?-----END [^-]*PRIVATE KEY-----/gi;
const BEARER_RE = /\b((?:bearer|basic)\s+)[^\s,;]+/gi;
const ASSIGNMENT_RE = /(\b(?:api[_-]?key|access[_-]?key|access[_-]?token|auth[_-]?token|bearer[_-]?token|password|passwd|passphrase|secret|token|credential|口令|密码)\b\s*(?:=|:|是|为)\s*)(['"]?)([^\s,'"`\];)}]{4,})(\2)?/gi;
const OPENAI_KEY_RE = /\b(?:sk|sk-proj)-[A-Za-z0-9_-]{12,}/g;
const GITHUB_TOKEN_RE = /\bgh[pousr]_[A-Za-z0-9]{20,}\b/g;
const SLACK_TOKEN_RE = /\bxox[baprs]-[A-Za-z0-9-]{20,}\b/g;

/** Redact private keys, tokens, and credential assignments before leaving the host/runtime. */
export function redactSensitiveText(raw) {
  if (typeof raw !== 'string' || !raw) return '';
  return raw
    .replace(PRIVATE_KEY_RE, '[REDACTED_PRIVATE_KEY]')
    .replace(BEARER_RE, '$1[REDACTED_TOKEN]')
    .replace(ASSIGNMENT_RE, '$1[REDACTED]')
    .replace(OPENAI_KEY_RE, '[REDACTED_API_KEY]')
    .replace(GITHUB_TOKEN_RE, '[REDACTED_GITHUB_TOKEN]')
    .replace(SLACK_TOKEN_RE, '[REDACTED_SLACK_TOKEN]');
}

function sanitizeSandboxEntry(threadId, raw) {
  const id = String(threadId || raw?.threadId || '').trim();
  if (!id || id.length > 200 || !raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const mode = raw.mode === 'cycle' ? 'cycle' : 'ephemeral';
  const createdAt = Number.isFinite(Number(raw.createdAt)) && Number(raw.createdAt) > 0
    ? Math.round(Number(raw.createdAt))
    : Date.now();
  const lastActiveAt = Number.isFinite(Number(raw.lastActiveAt)) && Number(raw.lastActiveAt) > 0
    ? Math.round(Number(raw.lastActiveAt))
    : createdAt;
  const cwd = typeof raw.cwd === 'string' && path.isAbsolute(raw.cwd) ? path.resolve(raw.cwd) : '';
  const sandboxDir = typeof raw.sandboxDir === 'string' && path.isAbsolute(raw.sandboxDir)
    ? path.resolve(raw.sandboxDir)
    : null;
  const cycleTitle = typeof raw.cycleTitle === 'string' && raw.cycleTitle.trim()
    ? raw.cycleTitle.trim().slice(0, 120)
    : null;
  const attachmentPaths = Array.isArray(raw.attachmentPaths)
    ? [...new Set(raw.attachmentPaths.filter((p) => typeof p === 'string' && path.isAbsolute(p)).map((p) => path.resolve(p)))].slice(-MAX_TRACKED_ATTACHMENTS)
    : [];
  return {
    ...(raw.cleanup && typeof raw.cleanup === 'object' ? { cleanup: structuredClone(raw.cleanup) } : {}),
    ...(raw.maintenanceError ? { maintenanceError: String(raw.maintenanceError).slice(0,500) } : {}),
    threadId: id,
    mode,
    createdAt,
    lastActiveAt,
    sandboxDir,
    cwd,
    cycleTitle,
    attachmentPaths,
    historyKey: typeof raw.historyKey === 'string' && raw.historyKey ? raw.historyKey : id,
  };
}

/**
 * Persistent registry of daily-clearing sandbox sessions (`ephemeral` and `cycle`).
 * Keeps exact in-memory activity timestamps with atomic 0600 JSON persistence.
 */
export class SandboxSessionStore {
  constructor(file, { idleMs = DEFAULT_SANDBOX_IDLE_MS } = {}) {
    this.file = path.resolve(String(file));
    const parsedIdle = Number(idleMs);
    this.idleMs = Number.isFinite(parsedIdle) && parsedIdle > 0 ? Math.round(parsedIdle) : DEFAULT_SANDBOX_IDLE_MS;
    this.sessions = new Map();
    this.lastFlushedAt = new Map();
    this.#load();
  }

  #load() {
    this.sessions.clear();
    try {
      const parsed = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      const rawMap = parsed?.sessions;
      if (!rawMap || typeof rawMap !== 'object' || Array.isArray(rawMap)) throw new Error('Invalid sandbox registry shape');
      const entries = Object.entries(rawMap)
        .map(([tid, raw]) => sanitizeSandboxEntry(tid, raw))
        .filter(Boolean)
        .sort((a, b) => a.lastActiveAt - b.lastActiveAt)
        ;
      for (const entry of entries) {
        this.sessions.set(entry.threadId, entry);
      }
    } catch (error) {
      if (error?.code !== 'ENOENT') {
        throw new Error('Sandbox registry unreadable; preserving file for recovery', { cause: error });
      }
    }
  }

  #save() {
    const payload = {
      version: 1,
      sessions: Object.fromEntries(this.sessions),
    };
    fs.mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 });
    const temporary = `${this.file}.${crypto.randomUUID()}.tmp`;
    try {
      const fd = fs.openSync(temporary, 'wx', 0o600);
      try {
        fs.writeFileSync(fd, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
      fs.renameSync(temporary, this.file);
      try { fs.chmodSync(this.file, 0o600); } catch { /* ignore */ }
    } catch (error) {
      // Restore the last durable registry; callers must not continue using an
      // in-memory cleanup/replacement that failed to persist.
      this.lastFlushedAt.clear();
      this.#load();
      throw error;
    } finally {
      try { if (fs.existsSync(temporary)) fs.unlinkSync(temporary); } catch { /* ignore */ }
    }
  }

  has(threadId) {
    const id = String(threadId || '').trim();
    return Boolean(id && this.sessions.has(id));
  }

  get(threadId) {
    const id = String(threadId || '').trim();
    const entry = id ? this.sessions.get(id) : null;
    return entry ? structuredClone(entry) : null;
  }

  describe(threadId) {
    const entry = this.get(threadId);
    if (!entry) return null;
    return {
      mode: entry.mode,
      maintenanceError: entry.maintenanceError || null,
      cleaning: Boolean(entry.cleanup),
      createdAt: entry.createdAt,
      lastActiveAt: entry.lastActiveAt,
      idleMs: this.idleMs,
      expiresAt: entry.lastActiveAt + this.idleMs,
    };
  }

  list() {
    return [...this.sessions.values()].map((entry) => structuredClone(entry));
  }

  snapshot() {
    const out = {};
    for (const [tid, entry] of this.sessions) {
      out[tid] = {
        mode: entry.mode,
        maintenanceError: entry.maintenanceError || null,
        cleaning: Boolean(entry.cleanup),
        createdAt: entry.createdAt,
        lastActiveAt: entry.lastActiveAt,
        idleMs: this.idleMs,
        expiresAt: entry.lastActiveAt + this.idleMs,
      };
    }
    return out;
  }

  register(threadId, meta = {}) {
    const entry = sanitizeSandboxEntry(threadId, { ...meta, threadId });
    if (!entry) throw new Error('Invalid sandbox thread entry');
    if (!this.sessions.has(entry.threadId) && this.sessions.size >= MAX_SANDBOX_SESSIONS) throw Object.assign(new Error('日清会话数量达到上限，现有会话仍保留。'), { status: 409, code: 'SANDBOX_LIMIT' });
    this.sessions.delete(entry.threadId);
    this.sessions.set(entry.threadId, entry);
    this.lastFlushedAt.set(entry.threadId, Date.now());
    this.#save();
    return structuredClone(entry);
  }

  patch(threadId, patch) {
    const entry = this.get(threadId);
    if (!entry) throw new Error('Sandbox session missing');
    return this.register(threadId, { ...entry, ...patch });
  }

  touch(threadId, timestampMs = Date.now(), { force = false } = {}) {
    const id = String(threadId || '').trim();
    const existing = id ? this.sessions.get(id) : null;
    if (!existing) return false;
    const ts = Number.isFinite(Number(timestampMs)) && Number(timestampMs) > 0
      ? Math.round(Number(timestampMs))
      : Date.now();
    const nextTs = Math.max(existing.lastActiveAt, ts);
    existing.lastActiveAt = nextTs;
    const prevFlush = this.lastFlushedAt.get(id) || 0;
    if (force || (Date.now() - prevFlush >= TOUCH_DISK_THROTTLE_MS)) {
      this.lastFlushedAt.set(id, Date.now());
      this.#save();
    }
    return true;
  }

  recordAttachment(threadId, filePath) {
    const id = String(threadId || '').trim();
    const existing = id ? this.sessions.get(id) : null;
    if (!existing || typeof filePath !== 'string' || !path.isAbsolute(filePath)) return false;
    const resolved = path.resolve(filePath);
    if (!existing.attachmentPaths.includes(resolved)) {
      existing.attachmentPaths = [...existing.attachmentPaths, resolved].slice(-MAX_TRACKED_ATTACHMENTS);
    }
    existing.lastActiveAt = Math.max(existing.lastActiveAt, Date.now());
    this.lastFlushedAt.set(id, Date.now());
    this.#save();
    return true;
  }

  replace(oldThreadId, newThreadId, patch = {}) {
    const oldId = String(oldThreadId || '').trim();
    const prev = oldId ? this.sessions.get(oldId) : null;
    const now = Date.now();
    const nextEntry = sanitizeSandboxEntry(newThreadId, {
      mode: prev?.mode || patch.mode || 'cycle',
      cwd: patch.cwd ?? prev?.cwd ?? '',
      sandboxDir: patch.sandboxDir ?? prev?.sandboxDir ?? null,
      cycleTitle: patch.cycleTitle ?? prev?.cycleTitle ?? null,
      createdAt: patch.createdAt ?? now,
      lastActiveAt: patch.lastActiveAt ?? now,
      attachmentPaths: [],
      historyKey: patch.historyKey || prev?.historyKey || oldId,
    });
    if (!nextEntry) throw new Error('Invalid replacement sandbox thread entry');
    if (oldId) {
      this.sessions.delete(oldId);
      this.lastFlushedAt.delete(oldId);
    }
    this.sessions.set(nextEntry.threadId, nextEntry);
    this.lastFlushedAt.set(nextEntry.threadId, now);
    this.#save();
    return structuredClone(nextEntry);
  }

  remove(threadId) {
    const id = String(threadId || '').trim();
    if (!id || !this.sessions.has(id)) return false;
    this.sessions.delete(id);
    this.lastFlushedAt.delete(id);
    this.#save();
    return true;
  }
}

function itemUserText(item) {
  if (!item || typeof item !== 'object') return '';
  if (typeof item.text === 'string' && item.text.trim()) return item.text.trim();
  if (Array.isArray(item.content)) {
    const parts = [];
    for (const block of item.content) {
      if (typeof block === 'string' && block.trim()) parts.push(block.trim());
      else if (block && typeof block === 'object' && block.type === 'text' && typeof block.text === 'string' && block.text.trim()) {
        parts.push(block.text.trim());
      } else if (block && typeof block === 'object' && block.type === 'input_text' && typeof block.text === 'string' && block.text.trim()) {
        parts.push(block.text.trim());
      }
    }
    return parts.join('\n').trim();
  }
  return '';
}

function itemAgentText(item) {
  if (!item || typeof item !== 'object') return '';
  if (typeof item.text === 'string' && item.text.trim()) return item.text.trim();
  if (Array.isArray(item.content)) {
    return item.content
      .filter((b) => b && typeof b === 'object' && (b.type === 'output_text' || b.type === 'text') && typeof b.text === 'string')
      .map((b) => b.text.trim())
      .filter(Boolean)
      .join('\n\n');
  }
  return '';
}

function extractTurnsDialogue(turns = []) {
  const rows = [];
  for (const turn of Array.isArray(turns) ? turns : []) {
    if (!turn || typeof turn !== 'object' || turn.isAuthFlowTurn) continue;
    const items = Array.isArray(turn.items) ? turn.items : [];
    const userParts = [];
    const agentParts = [];
    let hasToolCall = false;
    let hasSuccessfulTool = false;
    for (const row of items) {
      const item = row?.item && typeof row.item === 'object' ? row.item : row;
      const type = String(item?.type || '');
      const normType = type ? `${type[0].toLowerCase()}${type.slice(1)}` : '';
      if (normType === 'userMessage') {
        const cleaned = cleanRelayedUserText(itemUserText(item));
        if (cleaned && cleaned !== '/plan' && cleaned !== '/plan off') userParts.push(cleaned);
      } else if (normType === 'agentMessage') {
        const txt = itemAgentText(item);
        if (txt) agentParts.push(txt);
      } else if (normType === 'commandExecution' || normType === 'mcpToolCall' || normType === 'fileChange' || normType === 'webSearch') {
        hasToolCall = true;
        if (normType === 'commandExecution' && item?.exitCode === 0) hasSuccessfulTool = true;
        if (normType === 'mcpToolCall' && String(item?.status || '').toLowerCase() !== 'failed') hasSuccessfulTool = true;
        if (normType === 'fileChange' || normType === 'webSearch') hasSuccessfulTool = true;
      }
    }
    const ts = Number(turn.startedAt || turn.createdAt || turn.completedAt || 0) || 0;
    const id = String(turn.turnId || turn.id || '');
    if (userParts.length || agentParts.length) {
      const user = redactSensitiveText(userParts.join('\n').trim());
      const assistant = redactSensitiveText(agentParts.join('\n\n').trim());
      rows.push({
        id,
        ts: ts > 1e11 ? Math.floor(ts / 1000) : ts,
        user,
        assistant,
        hasToolCall,
        hasSuccessfulTool,
      });
    }
  }
  return rows;
}

/** Merge native Codex and external ledger turns into chronological redacted transcript text. */
export function extractSandboxDialogue({ codexTurns = [], externalTurns = [] } = {}) {
  const combined = [
    ...extractTurnsDialogue(codexTurns),
    ...extractTurnsDialogue(externalTurns),
  ];
  const seen = new Set();
  const deduped = [];
  for (const row of combined) {
    const fp = `${row.user}\n---\n${row.assistant.slice(0, 400)}`;
    if (seen.has(fp)) continue;
    seen.add(fp);
    deduped.push(row);
  }
  deduped.sort((a, b) => (a.ts || 0) - (b.ts || 0));

  const lines = [];
  for (const row of deduped) {
    if (row.user) lines.push(`用户：${row.user}`);
    if (row.assistant) lines.push(`助手：${row.assistant}`);
  }
  let text = lines.join('\n\n').trim();
  return { turnsCount: deduped.length, text, turns: deduped };
}

function parseDistillationJson(rawContent) {
  let cleaned = String(rawContent || '')
    .replace(/<think>[\s\S]*?<\/think>/gi, '')
    .trim();
  const fence = cleaned.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fence) cleaned = fence[1].trim();
  const objMatch = cleaned.match(/\{[\s\S]*\}/);
  if (!objMatch) return null;
  try {
    const parsed = JSON.parse(objMatch[0]);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const flag = parsed.worth_saving ?? parsed.worthSaving;
    if (typeof flag !== 'boolean' || !Array.isArray(parsed.memories) || parsed.memories.some(m => typeof m !== 'string')) return null;
    const worthSaving = flag;
    if (worthSaving && !parsed.memories.some(m => m.trim().length >= 4)) return null;
    const rawList = Array.isArray(parsed.memories) ? parsed.memories : [];
    const memories = [];
    const seen = new Set();
    for (const item of rawList) {
      const s = redactSensitiveText(String(item || '').trim().replace(/^[-*•\d.\s]+/, '').trim());
      if (!s || s.length < 4 || seen.has(s)) continue;
      seen.add(s);
      memories.push(s.slice(0, 400));
      if (memories.length >= 8) break;
    }
    return { worthSaving: worthSaving && memories.length > 0, memories };
  } catch {
    return null;
  }
}

async function queryLocalDistiller({ prompt, model, endpoints, fetchImpl, timeoutMs }) {
  const systemPrompt = [
    '/no_think',
    '你是 MemoryBridge 长期记忆提炼助手。',
    '任务：从一段即将被清空的“日清沙箱会话”对话中，只提取对未来仍有长期价值的信息：',
    '1) 用户明确偏好、工作习惯、固定路径或命令规范；',
    '2) 真实基础设施、服务端口、项目结构、已验证的技术结论/Bug根因与修复结果；',
    '3) 用户要求记住的业务规则、决定或待办跟进。',
    '忽略寒暄、一次性测试问答、大段报错日志本身以及临时中间试错过程，切勿保留任何密钥或 Token。',
    '只输出严格 JSON：{"worth_saving": boolean, "memories": ["要点1", "要点2"]}；若无长期价值，输出 {"worth_saving": false, "memories": []}。',
  ].join('\n');

  let lastError = null;
  for (const endpoint of endpoints) {
    try {
      const isOllamaNative = /\/api\/chat(?:\b|$)/i.test(endpoint);
      const body = isOllamaNative
        ? {
            model,
            stream: false,
            think: false,
            format: 'json',
            options: { temperature: 0.1, num_predict: 384 },
            messages: [
              { role: 'system', content: systemPrompt },
              { role: 'user', content: prompt },
            ],
          }
        : {
            model,
            temperature: 0.1,
            max_tokens: 384,
            response_format: { type: 'json_object' },
            messages: [
              { role: 'system', content: systemPrompt },
              { role: 'user', content: prompt },
            ],
          };
      const res = await fetchImpl(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!res.ok) {
        try { await res.body?.cancel(); } catch {}
        lastError = new Error(`HTTP ${res.status} from ${endpoint}`);
        continue;
      }
      const data = await res.json();
      const rawText = isOllamaNative
        ? (data?.message?.content || '')
        : (data?.choices?.[0]?.message?.content || '');
      const parsed = parseDistillationJson(rawText);
      if (parsed) return { ok: true, endpoint, ...parsed };
      lastError = new Error(`Unparseable distillation output from ${endpoint}`);
    } catch (error) {
      lastError = error;
    }
  }
  return { ok: false, error: lastError };
}

/**
 * Distill durable takeaways from an expiring sandbox thread using local `qwen3:4b-instruct`
 * and durably fsync them into MemoryBridge's local pending spool BEFORE deletion.
 */
export async function distillSandboxConversation({
  threadId,
  title = '',
  cwd = '',
  codexTurns = [],
  externalTurns = [],
  spoolDir = '',
  env = process.env,
  fetchImpl = (...args) => globalThis.fetch(...args),
  model = String(env?.CWEB_SANDBOX_SUMMARY_MODEL || DEFAULT_SANDBOX_SUMMARY_MODEL).trim() || DEFAULT_SANDBOX_SUMMARY_MODEL,
  endpoints = null,
  // A cold CPU-only Ollama model can spend tens of seconds loading weights.
  timeoutMs = 90_000,
  dialogue = null,
} = {}) {
  const { turnsCount, text } = dialogue || extractSandboxDialogue({ codexTurns, externalTurns });
  if (!turnsCount || !text) {
    return { status: 'empty', wrote: false, memories: [], turnsCount };
  }

  if (text.length > MAX_DIALOGUE_CHARS) {
    // Every chunk is considered. Never discard the middle then delete its source.
    if (text.length > 2_000_000) return { status: 'deferred_dialogue_too_large', wrote: false, turnsCount };
    let wrote = false; const receipts = [];
    for (let offset = 0; offset < text.length; offset += MAX_DIALOGUE_CHARS) {
      const result = await distillSandboxConversation({ threadId, title, cwd, spoolDir, env, fetchImpl, model, endpoints, timeoutMs,
        dialogue: { turnsCount, text: text.slice(offset, offset + MAX_DIALOGUE_CHARS) } });
      if (!['distilled', 'already_distilled', 'not_worth_saving', 'empty'].includes(result.status)) return result;
      wrote ||= result.wrote; if (result.receiptId) receipts.push(result.receiptId);
    }
    return { status: 'distilled', wrote, receiptIds: receipts, turnsCount };
  }

  const configuredSpool = spoolDir ? path.resolve(spoolDir) : null;
  const resolvedDefaultSpool = resolveMemoryBridgeSpoolDir(env);
  const spoolActive = Boolean(configuredSpool || env?.MEMORYBRIDGE_SPOOL_DIR || fs.existsSync(resolvedDefaultSpool));
  if (!spoolActive) {
    return { status: 'deferred_no_spool', wrote: false, memories: [], turnsCount };
  }

  const explicitUrl = String(env?.CWEB_SANDBOX_SUMMARY_URL || '').trim();
  const targetEndpoints = Array.isArray(endpoints) && endpoints.length
    ? endpoints
    : (explicitUrl ? [explicitUrl] : [DEFAULT_SANDBOX_OLLAMA_URL]);

  const llm = await queryLocalDistiller({
    prompt: `会话名称：${title || '沙箱会话'}\n工作目录：${cwd || '未知'}\n\n对话内容：\n${text}`,
    model,
    endpoints: targetEndpoints,
    fetchImpl,
    timeoutMs,
  });
  if (!llm.ok) {
    return {
      status: 'deferred_llm_unavailable',
      wrote: false,
      memories: [],
      turnsCount,
      error: String(llm.error?.message || llm.error || 'Local summary model unavailable'),
    };
  }
  if (!llm.worthSaving) {
    return { status: 'not_worth_saving', wrote: false, memories: [], turnsCount, endpoint: llm.endpoint };
  }

  const headerTitle = String(title || '日清沙箱会话').trim().slice(0, 100);
  const summaryText = `[日清沙箱记忆沉淀 · ${headerTitle}]\n${llm.memories.map((m) => `- ${m}`).join('\n')}`;
  const digest = crypto.createHash('sha256').update(summaryText, 'utf8').digest('hex').slice(0, 16);
  const receipt = writeLocalSpoolMemory({
    receipt: true,
    ...(configuredSpool ? { spoolDir: configuredSpool } : {}),
    env,
    content: summaryText,
    sourceAgent: 'codex-web-sandbox',
    sessionId: threadId || null,
    role: 'memory',
    project: cwd ? path.basename(path.resolve(cwd)) || null : null,
    metadata: {
      mode: 'sandbox_distilled',
      thread_id: threadId || undefined,
      thread_name: headerTitle,
      cwd: cwd || undefined,
      summary_model: model,
    },
    idempotencyScope: `sandbox-distill:${threadId || 'anon'}:${digest}`,
  });
  return {
    status: receipt.status === 'written' ? 'distilled' : receipt.status === 'duplicate' ? 'already_distilled' : 'deferred_spool_write_failed',
    wrote: receipt.status === 'written',
    receiptId: receipt.id || null,
    memories: llm.memories,
    summaryText,
    turnsCount,
    endpoint: llm.endpoint,
  };
}

/** Remove captured dialogue for a deleted session; queued long-term memories remain independent assets. */
export function purgePendingSpoolForSessions(sessionIds = [], { spoolDir = '', env = process.env } = {}) {
  const targets = new Set(
    (Array.isArray(sessionIds) ? sessionIds : [...(sessionIds || [])])
      .map((s) => String(s || '').trim())
      .filter(Boolean),
  );
  if (!targets.size) return 0;
  const root = spoolDir ? path.resolve(spoolDir) : resolveMemoryBridgeSpoolDir(env);
  const pendingDir = path.join(root, 'pending');
  let entries;
  try {
    const st = fs.lstatSync(pendingDir);
    if (st.isSymbolicLink() || !st.isDirectory()) return 0;
    entries = fs.readdirSync(pendingDir, { withFileTypes: true });
  } catch {
    return 0;
  }
  let removed = 0;
  for (const ent of entries) {
    if (!ent.name.endsWith('.json')) continue;
    const fp = path.join(pendingDir, ent.name);
    try {
      const fst = fs.lstatSync(fp);
      if (fst.isSymbolicLink() || !fst.isFile()) continue;
      const doc = JSON.parse(fs.readFileSync(fp, 'utf8'));
      if (!['user', 'assistant'].includes(doc?.role)) continue;
      if (doc?.metadata?.mode === 'sandbox_distilled' || doc?.metadata?.summary_kind) continue;
      const sid = String(doc?.session_id || '').trim();
      const metaTid = String(doc?.metadata?.thread_id || '').trim();
      if ((sid && targets.has(sid)) || (metaTid && targets.has(metaTid))) {
        fs.rmSync(fp, { force: true });
        removed += 1;
      }
    } catch {
      // Never abort cleanup on one unreadable/concurrent spool item
    }
  }
  return removed;
}
