import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const USER_REQ_RE = /<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/i;
const SYS_REMINDER_RE = /<system-reminder>[\s\S]*?<\/system-reminder>/gi;
const HANDOFF_COMMENT_RE = /<!-- CWEB_HANDOFF_START -->[\s\S]*?<!-- CWEB_HANDOFF_END -->(?:\r?\n)*/g;
const HANDOFF_BRACKET_RE = /\[(?:前序轮次（由 [^\n]*? 在同一工作区执行）摘要：|已压缩的前序[^\n]*?（Compacted Context）：)[\s\S]*?\](?=\n\n|\s*$)/g;
const SETTINGS_SNAP_RE = /Current user-maintained [\w-]+ settings \(revision \d+\)\.\s*(?:This snapshot supersedes earlier settings from this source\.[^\n]*\s*)?(?:No saved content is currently configured in this scope\.[^\n]*\s*)?/g;
const WORKSPACE_SNAP_RE = /\[Workspace Snapshot · [^\]]+\][\s\S]*?guidance:\s*Use actual workspace files and command outputs as ground truth; expand directly into the user request below\.(?:\r?\n)*/g;
const DSH_RECONNECT_PREFIX = '上游流响应超时已自动重连';

export function cleanRelayedUserText(raw) {
  if (typeof raw !== 'string' || !raw) return '';
  const match = USER_REQ_RE.exec(raw);
  let value = match ? match[1] : raw;
  value = value
    .replace(HANDOFF_COMMENT_RE, '')
    .replace(SYS_REMINDER_RE, '')
    .replace(SETTINGS_SNAP_RE, '')
    .replace(WORKSPACE_SNAP_RE, '')
    .replace(HANDOFF_BRACKET_RE, '');
  return value.replace(/\n{3,}/g, '\n\n').trim();
}

export function mapEngineToSourceAgent(engine) {
  const key = String(engine || '').trim().toLowerCase();
  if (key === 'agy' || key === 'antigravity') return 'antigravity';
  if (key === 'dsh') return 'dsh';
  return key || 'external';
}

export function resolveMemoryBridgeSpoolDir(env = process.env) {
  const explicit = String(env?.MEMORYBRIDGE_SPOOL_DIR || '').trim();
  if (explicit) return path.resolve(explicit);
  const home = String(env?.HOME || process.env.HOME || os.homedir()).trim();
  return path.join(home, '.memorybridge', 'spool');
}

function fsyncDirBestEffort(dirPath, required = false) {
  let fd = null;
  try {
    fd = fs.openSync(dirPath, 'r');
    fs.fsyncSync(fd);
  } catch (error) {
    if (required) throw error;
    // Best-effort directory fsync
  } finally {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch {}
    }
  }
}

export function writeLocalSpoolMemory({
  spoolDir,
  env = process.env,
  content,
  sourceAgent,
  sessionId = null,
  role,
  project = null,
  metadata = {},
  idempotencyScope = '',
  receipt = false,
}) {
  try {
    const trimmed = String(content || '').trim();
    if (!trimmed) return receipt ? { status: 'failed' } : false;
    const root = spoolDir ? path.resolve(spoolDir) : resolveMemoryBridgeSpoolDir(env);
    // Only write on hosts where MemoryBridge spool directory is provisioned (or explicitly configured).
    if (!spoolDir && !env?.MEMORYBRIDGE_SPOOL_DIR && !fs.existsSync(root)) {
      return receipt ? { status: 'failed' } : false;
    }
    const pendingDir = path.join(root, 'pending');
    const sentDir = path.join(root, 'sent');
    fs.mkdirSync(pendingDir, { recursive: true, mode: 0o700 });

    const agent = String(sourceAgent || 'unknown').slice(0, 80);
    const session = sessionId ? String(sessionId).slice(0, 256) : null;
    const contentDigest = crypto.createHash('sha256').update(trimmed, 'utf8').digest('hex');
    const scope = String(idempotencyScope || session || '').slice(0, 200);
    const idempotencyKey = `${agent}:${scope}:${role}:${contentDigest.slice(0, 24)}`.slice(0, 512);
    const safeId = crypto.createHash('sha256').update(idempotencyKey, 'utf8').digest('hex');
    const target = path.join(pendingDir, `${safeId}.json`);
    for (const existing of [target, path.join(sentDir, `${safeId}.json`)]) {
      if (!fs.existsSync(existing)) continue;
      const document = JSON.parse(fs.readFileSync(existing, 'utf8'));
      if (document.idempotency_key !== idempotencyKey || document.content !== trimmed) throw new Error('Invalid spool receipt');
      if (receipt) {
        const fd = fs.openSync(existing, 'r');
        try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
        fsyncDirBestEffort(path.dirname(existing), true);
      }
      return receipt ? { status: 'duplicate', id: safeId } : false;
    }

    const cleanMeta = {};
    if (metadata && typeof metadata === 'object') {
      for (const [k, v] of Object.entries(metadata)) {
        if (v !== undefined && v !== null && v !== '') cleanMeta[k] = v;
      }
    }

    const payload = {
      content: trimmed,
      source_agent: agent,
      source_device: os.hostname().slice(0, 160),
      session_id: session,
      role,
      project: project ? String(project).slice(0, 256) : null,
      metadata: cleanMeta,
      idempotency_key: idempotencyKey,
      created_at: new Date().toISOString(),
    };

    const tmp = path.join(pendingDir, `.${safeId}.${crypto.randomUUID()}.tmp`);
    let fd = null;
    try {
      fd = fs.openSync(tmp, 'wx', 0o600);
      fs.writeFileSync(fd, JSON.stringify(payload), 'utf8');
      fs.fsyncSync(fd);
    } finally {
      if (fd !== null) {
        try { fs.closeSync(fd); } catch {}
      }
    }
    try {
      fs.chmodSync(tmp, 0o600);
      fs.renameSync(tmp, target);
      fsyncDirBestEffort(pendingDir, receipt);
    } finally {
      try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch {}
    }
    return receipt ? { status: 'written', id: safeId } : true;
  } catch {
    return receipt ? { status: 'failed' } : false;
  }
}

function extractTurnUserText(turn) {
  const items = Array.isArray(turn?.items) ? turn.items : [];
  const parts = [];
  for (const item of items) {
    if (item?.type !== 'userMessage') continue;
    if (typeof item.text === 'string' && item.text.trim()) {
      parts.push(item.text.trim());
    } else if (Array.isArray(item.content)) {
      for (const block of item.content) {
        if (typeof block === 'string' && block.trim()) parts.push(block.trim());
        else if (block && typeof block === 'object' && block.type === 'text' && typeof block.text === 'string' && block.text.trim()) {
          parts.push(block.text.trim());
        }
      }
    }
  }
  return cleanRelayedUserText(parts.join('\n').trim());
}

function extractTurnAssistantText(turn) {
  const items = Array.isArray(turn?.items) ? turn.items : [];
  const parts = [];
  for (const item of items) {
    if (item?.type === 'agentMessage' && typeof item.text === 'string' && item.text.trim()) {
      parts.push(item.text.trim());
    }
  }
  return parts.join('\n\n').trim();
}

export function spoolCompletedExternalTurn({
  threadId,
  turn,
  engine,
  engineSessionId = null,
  cwd = null,
  env = process.env,
}) {
  if (!turn || typeof turn !== 'object' || turn.isAuthFlowTurn) return { user: false, assistant: false };
  if (turn.status !== 'completed') return { user: false, assistant: false };
  const sourceAgent = mapEngineToSourceAgent(engine || turn.engine);
  const userText = extractTurnUserText(turn);
  const assistantText = extractTurnAssistantText(turn);
  const sessionScope = String(engineSessionId || threadId || '').trim();
  const turnId = String(turn.turnId || turn.id || '');
  const meta = {
    thread_id: threadId || undefined,
    turn_id: turnId || undefined,
    model: turn.model || undefined,
    cwd: cwd || undefined,
  };

  let wroteUser = false;
  if (userText && userText !== '/plan' && userText !== '/plan off' && !userText.startsWith(DSH_RECONNECT_PREFIX)) {
    wroteUser = writeLocalSpoolMemory({
      env,
      content: userText,
      sourceAgent,
      sessionId: sessionScope || threadId || null,
      role: 'user',
      metadata: meta,
      idempotencyScope: sessionScope || threadId,
    });
  }

  let wroteAssistant = false;
  if (assistantText) {
    wroteAssistant = writeLocalSpoolMemory({
      env,
      content: assistantText,
      sourceAgent,
      sessionId: sessionScope || threadId || null,
      role: 'assistant',
      metadata: meta,
      idempotencyScope: sessionScope || threadId,
    });
  }
  return { user: wroteUser, assistant: wroteAssistant };
}

export function attachDshCordisMemoryHook(ctx, { cwd = null, model = null, env = process.env } = {}) {
  if (!ctx || typeof ctx.on !== 'function') return;
  const turnReplies = new Map();
  ctx.on('session/event', (session, event) => {
    try {
      const sessionId = String(session?.id || '');
      if (!sessionId || !event || typeof event !== 'object') return;
      const data = event.data || {};
      if (event.type === 'user/message') {
        if (data?.source?.kind !== 'user') return;
        const raw = Array.isArray(data.content)
          ? data.content.filter((b) => b?.type === 'text' && typeof b.text === 'string').map((b) => b.text).join('\n')
          : '';
        const cleaned = cleanRelayedUserText(raw);
        if (!cleaned || cleaned === '/plan' || cleaned === '/plan off' || cleaned.startsWith(DSH_RECONNECT_PREFIX)) return;
        writeLocalSpoolMemory({
          env,
          content: cleaned,
          sourceAgent: 'dsh',
          sessionId,
          role: 'user',
          metadata: { turn_id: data.id || `seq-${event.seq}`, model, cwd },
          idempotencyScope: sessionId,
        });
      } else if (event.type === 'assistant/message') {
        const blocks = data?.message?.content;
        if (!Array.isArray(blocks)) return;
        const text = blocks
          .filter((b) => b?.type === 'text' && typeof b.text === 'string')
          .map((b) => b.text.trim())
          .filter(Boolean)
          .join('\n\n');
        if (!text) return;
        const key = `${sessionId}:${data.turn ?? 0}`;
        const list = turnReplies.get(key) || [];
        list.push(text);
        turnReplies.set(key, list);
      } else if (event.type === 'turn/end') {
        const key = `${sessionId}:${data.turn ?? 0}`;
        const list = turnReplies.get(key);
        turnReplies.delete(key);
        if (!list || !list.length) return;
        const joined = list.join('\n\n');
        writeLocalSpoolMemory({
          env,
          content: joined,
          sourceAgent: 'dsh',
          sessionId,
          role: 'assistant',
          metadata: { turn_id: `turn-${data.turn ?? event.seq}`, model, cwd },
          idempotencyScope: sessionId,
        });
      }
    } catch {
      // Reliability boundary: never disrupt dsh execution
    }
  });
}
