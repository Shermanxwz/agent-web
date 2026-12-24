import crypto from 'node:crypto';
import path from 'node:path';

export const SAFE_THREAD_ID = /^[A-Za-z0-9_-]{1,80}$/;
// A stale tab or notification can read a deleted topic. Only explicit creation
// allocates these opaque IDs. Keep on-demand creation for named integrations.
export function threadForRead(store, id) {
  if (/^(?:gm|m|th)_[a-z0-9]+_[a-f0-9]{6}$/.test(id)) {
    return store.state.threads.find(t => t.id === id);
  }
  return store.ensureThread(id);
}

export const SAFE_MEDIA_NAME = /^[A-Za-z0-9._-]{1,160}$/;
export const MAX_BODY_BYTES = 10 * 1024 * 1024;
import { MAX_COMPANION_UPLOAD_BYTES, MAX_COMPANION_ATTACHMENTS } from '../../public/companion-content.js';
export { MAX_COMPANION_UPLOAD_BYTES, MAX_COMPANION_ATTACHMENTS };
export const MAX_COMPANION_UPLOAD_JSON_BYTES = 28 * 1024 * 1024;
export const MAX_HOLD_QUEUE_PER_THREAD = 20;

export const NATIVE_APPROVAL_CONFIRM_MS = 10_000;

export const NATIVE_APPROVAL_HINT_RE = /(?:(?:原端|网页端)[^\n]{0,24}(?:审核|审批|授权|允许|确认)|弹出(?:权限|工具)?(?:审核|审批|授权|确认)|(?:权限|工具)(?:审核|审批|授权)(?:弹窗|卡片|确认)|(?:muse\.ai|chatgpt\.com|gemini\.google\.com)[^\n]{0,24}(?:允许|审批|审核|确认|授权)|native\s+(?:permission\s+|tool\s+)?approval)/i;

export function isNativeApprovalHintText(text) {
  return NATIVE_APPROVAL_HINT_RE.test(String(text || ''));
}

export const NATIVE_APPROVAL_ACTIVE_STATES = Object.freeze(['working', 'thinking', 'dispatched', 'waiting_human', 'waiting_input']);
export const NATIVE_APPROVAL_ACTIVE_STATUSES = Object.freeze(['running', 'waiting_input', 'waiting_human']);

export function isNativeApprovalActiveRun(run) {
  if (!run || typeof run !== 'object') return false;
  return NATIVE_APPROVAL_ACTIVE_STATUSES.includes(run.status)
    || NATIVE_APPROVAL_ACTIVE_STATES.includes(run.state);
}

export function isNativeApprovalHintConfirmed(run, nowMs = Date.now(), confirmDelayMs = NATIVE_APPROVAL_CONFIRM_MS) {
  if (!isNativeApprovalActiveRun(run)) return false;
  const hasHint = Boolean(run.approval_hint)
    || isNativeApprovalHintText(run.step_detail)
    || isNativeApprovalHintText(run.status_text)
    || isNativeApprovalHintText(run.phase);
  if (!hasHint) return false;
  if (run.approval_confirmed === true) return true;
  const delay = Math.max(0, Number(confirmDelayMs) || 0);
  if (delay === 0) return true;
  const rawTs = run.approval_quiet_since || run.updated_at || run.started_at;
  const ms = typeof rawTs === 'number'
    ? (rawTs > 1e12 ? rawTs : rawTs * 1000)
    : Date.parse(String(rawTs || ''));
  return Number.isFinite(ms) && (nowMs - ms) >= delay;
}

export const MIME_BY_EXT = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.pdf': 'application/pdf',
  '.txt': 'text/plain; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
};

export function timingSafeEqualStr(a, b) {
  const ab = Buffer.from(String(a || ''), 'utf8');
  const bb = Buffer.from(String(b || ''), 'utf8');
  if (ab.length !== bb.length || ab.length === 0) return false;
  return crypto.timingSafeEqual(ab, bb);
}

export function sendJson(res, status, data, extraHeaders = {}) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    ...extraHeaders,
  });
  res.end(body);
}

export async function readBodyBuffer(req, maxBytes = MAX_BODY_BYTES) {
  const declaredLength = Number(req?.headers?.['content-length']);
  if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
    throw Object.assign(new Error('Payload too large'), { status: 413, code: 'FILE_TOO_LARGE' });
  }
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > maxBytes) {
      throw Object.assign(new Error('Payload too large'), { status: 413, code: 'FILE_TOO_LARGE' });
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

export async function readJsonBody(req, maxBytes = 2 * 1024 * 1024) {
  const buf = await readBodyBuffer(req, maxBytes);
  const text = buf.toString('utf8').trim();
  if (!text) return {};
  try {
    return JSON.parse(text);
  } catch {
    throw Object.assign(new Error('Invalid JSON body'), { status: 400 });
  }
}

export async function readCompanionUploadPayload(req, readJson) {
  const rawType = String(req?.headers?.['content-type'] || '').split(';', 1)[0].trim().toLowerCase();
  if (rawType === 'application/json' || (rawType.startsWith('application/') && rawType.endsWith('+json'))) {
    const body = await readJson(req, MAX_COMPANION_UPLOAD_JSON_BYTES);
    return { mode: 'json', body: body && typeof body === 'object' ? body : {} };
  }
  const rawFilenameHeader = String(req?.headers?.['x-cweb-filename'] || '').trim();
  let decodedName = rawFilenameHeader;
  if (rawFilenameHeader) {
    try { decodedName = decodeURIComponent(rawFilenameHeader); } catch { decodedName = rawFilenameHeader; }
  }
  const safeName = path.basename(String(decodedName || 'upload.bin')).trim() || 'upload.bin';
  const buffer = await readBodyBuffer(req, MAX_COMPANION_UPLOAD_BYTES);
  const mime = rawType || MIME_BY_EXT[path.extname(safeName).toLowerCase()] || 'application/octet-stream';
  return {
    mode: 'binary',
    body: {
      name: safeName,
      mime,
      buffer,
    },
  };
}

export function sanitizeHoldAttachments(attachments) {
  if (!Array.isArray(attachments)) return [];
  return attachments
    .slice(0, MAX_COMPANION_ATTACHMENTS)
    .map((a) => {
      const storedName = SAFE_MEDIA_NAME.test(String(a?.stored_name || '')) ? String(a.stored_name) : '';
      if (!storedName) return null;
      const mime = String(a?.mime || 'application/octet-stream').slice(0, 120);
      return {
        name: String(a?.name || storedName).slice(0, 160),
        stored_name: storedName,
        mime,
        size: Math.max(0, Number(a?.size) || 0),
        is_image: Boolean(a?.is_image || mime.toLowerCase().startsWith('image/')),
      };
    })
    .filter(Boolean);
}

export function createHoldQueueItem({ threadId = 'main', text = '', attachments = [], id = '' } = {}) {
  const cleanTid = SAFE_THREAD_ID.test(String(threadId || '')) ? String(threadId) : 'main';
  const cleanId = SAFE_THREAD_ID.test(String(id || ''))
    ? String(id)
    : `q_${Date.now().toString(36)}_${crypto.randomBytes(4).toString('hex')}`;
  return {
    id: cleanId,
    thread_id: cleanTid,
    text: String(text || '').trim(),
    attachments: sanitizeHoldAttachments(attachments),
    created_at: new Date().toISOString(),
  };
}

export function normalizeHoldQueueMap(raw) {
  const out = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  for (const [tid, list] of Object.entries(raw)) {
    if (!SAFE_THREAD_ID.test(String(tid || '')) || !Array.isArray(list)) continue;
    const cleaned = [];
    for (const entry of list.slice(0, MAX_HOLD_QUEUE_PER_THREAD)) {
      if (!entry || typeof entry !== 'object') continue;
      const text = String(entry.text || '').trim();
      const attachments = sanitizeHoldAttachments(entry.attachments);
      if (!text && !attachments.length) continue;
      cleaned.push({
        id: SAFE_THREAD_ID.test(String(entry.id || ''))
          ? String(entry.id)
          : `q_${Date.now().toString(36)}_${crypto.randomBytes(4).toString('hex')}`,
        thread_id: tid,
        text,
        attachments,
        created_at: String(entry.created_at || new Date().toISOString()),
      });
    }
    if (cleaned.length) out[tid] = cleaned;
  }
  return out;
}

export function collectHoldQueueMediaNames(holdQueue, threadId = null) {
  const names = new Set();
  if (!holdQueue || typeof holdQueue !== 'object') return names;
  const entries = threadId !== null
    ? [[threadId, holdQueue[threadId]]]
    : Object.entries(holdQueue);
  for (const [, list] of entries) {
    if (!Array.isArray(list)) continue;
    for (const item of list) {
      for (const att of item?.attachments || []) {
        if (att?.stored_name && SAFE_MEDIA_NAME.test(att.stored_name)) {
          names.add(att.stored_name);
        }
      }
    }
  }
  return names;
}
