import { selectCompanionFiles, MAX_COMPANION_UPLOAD_BYTES, MAX_COMPANION_ATTACHMENTS } from './companion-content.js';
export { nativeApprovalHref } from './companion-review.js';
import { UploadQueue } from './attachment-uploads.js';

export { MAX_COMPANION_UPLOAD_BYTES, MAX_COMPANION_ATTACHMENTS };
export { companionReplyMarkdown } from './companion-content.js';
export const MAX_TEXTAREA_HEIGHT = 190;
export const NATIVE_APPROVAL_CONFIRM_MS = 10_000;
export const NATIVE_APPROVAL_HINT_RE = /(?:(?:原端|网页端)[^\n]{0,24}(?:审核|审批|授权|允许|确认)|弹出(?:权限|工具)?(?:审核|审批|授权|确认)|(?:权限|工具)(?:审核|审批|授权)(?:弹窗|卡片|确认)|(?:muse\.ai|chatgpt\.com|gemini\.google\.com)[^\n]{0,24}(?:允许|审批|审核|确认|授权)|native\s+(?:permission\s+|tool\s+)?approval)/i;

const CLOSED_TURN_STATES = new Set(['replied', 'covered', 'expired', 'unconfirmed', 'failed', 'interrupted', 'timed_out']);

function messageTime(m) {
  const at = m.updated_at ?? m.created_at;
  return m.revision_ms || (typeof at === 'number' ? at * 1000 : Date.parse(at));
}

export function latestCompanionMessage(previous, incoming) {
  if (!previous) return incoming;
  if (CLOSED_TURN_STATES.has(previous.turn_status) && !CLOSED_TURN_STATES.has(incoming.turn_status)
      && (incoming.role === 'user' || incoming.streaming)) return previous;
  const delta = messageTime(incoming) - messageTime(previous);
  if (previous.streaming === false && incoming.streaming &&
      !(previous.turn_status === 'awaiting_reply' && delta > 0)) return previous;
  if (delta < 0 && !CLOSED_TURN_STATES.has(incoming.turn_status)) return previous;
  if (previous.turn_status === 'working' && incoming.turn_status === 'pending') return previous;
  return incoming;
}

// Replay just the changes received while this state request was in flight.
// A null value is a withdrawal, including one that arrived before initial load.
export function mergeCompanionSnapshot(snapshot, changes) {
  const byId = new Map(snapshot.map(m => [m.id, m]));
  for (const [id, msg] of changes) {
    if (msg === null) byId.delete(id);
    else byId.set(id, latestCompanionMessage(byId.get(id), msg));
  }
  return [...byId.values()];
}

// A delayed /send acknowledgement cannot put a completed turn back into the composer.
export function acceptsRun(messages, run) {
  const id = run?.turn_id || run?.run_id;
  if (!id || ['done', 'completed', 'error'].includes(run.state || run.status)) return false;
  return !messages.some(m => m.thread_id === run.thread_id && m.turn_id === id && !m.proactive &&
    (CLOSED_TURN_STATES.has(m.turn_status) || (m.role === 'assistant' && !m.streaming && m.final !== false)));
}

// Apply stream observations by identity. An older result can finish while a
// newer turn is still running, or the server may promote an earlier pickup.
export function acceptCompanionReply(messages, ev) {
  const incoming = ev.message;
  if (!incoming) return true;
  const old = messages.find(m => m.id === incoming.id);
  const draft = ev.type !== 'done' && !ev.final;
  if (draft && messages.some(m => m.role === 'user' && m.thread_id === incoming.thread_id &&
      m.turn_id === incoming.turn_id && CLOSED_TURN_STATES.has(m.turn_status))) return false;
  if (!old) return true;
  if (draft && (!old.streaming && old.final !== false || CLOSED_TURN_STATES.has(old.turn_status))) return false;
  return latestCompanionMessage(old, incoming) === incoming;
}

export function applyCompanionReply(messages, ev, onChange) {
  const reply = ev.message;
  if (!reply?.turn_id || reply.proactive || ev.proactive) return;
  const final = ev.type === 'done' || ev.final;
  const covered = new Set(reply.covered_turn_ids || []);
  for (const m of messages) {
    if (m.thread_id !== reply.thread_id) continue;
    const primary = m.turn_id === reply.turn_id;
    if (!primary && !covered.has(m.turn_id)) continue;
    if (m.role === 'user') {
      m.turn_status = final ? 'replied' : 'working';
      if (!primary) m.covered_by_turn_id = reply.turn_id;
      if (primary && reply.progress) m.progress = reply.progress;
    } else if (!primary && (m.streaming || m.final === false)) {
      Object.assign(m, { turn_status: 'covered', streaming: false, final: false });
    } else continue;
    onChange?.(m);
  }
}

export function applyCompanionStatus(messages, run, onChange) {
  if (!run?.turn_id) return;
  const state = run.state || run.status;
  for (const m of messages) {
    if (m.thread_id !== run.thread_id || m.turn_id !== run.turn_id || CLOSED_TURN_STATES.has(m.turn_status)) continue;
    if (m.role === 'user') {
      if (state === 'error') {
        m.turn_status = 'failed';
        m.failure_reason = run.status_text || run.step_detail;
      } else if (['done', 'completed'].includes(state)) m.turn_status = 'awaiting_reply';
      else if (['working', 'running', 'thinking', 'waiting_input', 'waiting_human'].includes(state)) {
        m.turn_status = 'working';
        m.picked_up_at ||= run.updated_at;
      } else continue;
      if (run.progress) m.progress = run.progress;
    } else if (['error', 'done', 'completed'].includes(state) && (m.streaming || m.final === false)) {
      Object.assign(m, { turn_status: state === 'error' ? 'failed' : 'awaiting_reply', streaming: false, final: false });
    } else continue;
    onChange?.(m);
  }
}

export function decorateDelivery(tag, msg, tr) {
  const state = msg.turn_status;
  const text = {
    expired: tr('已过期 · 结果未确认', 'Expired · Outcome unknown'),
    unconfirmed: tr('结果未确认', 'Outcome unknown'),
    interrupted: tr('已停止', 'Stopped'),
    timed_out: tr('等待超时', 'Timed out'),
    failed: tr('执行失败', 'Failed'),
    awaiting_reply: tr('已报告完成 · 等待终稿', 'Completion reported · Awaiting final reply'),
  }[state];
  if (text) {
    tag.classList.remove('ok', 'working');
    tag.classList.add('warn');
    tag.removeAttribute('data-cooldown-wake-at');
    tag.textContent = msg.failure_reason ? text + ' · ' + msg.failure_reason.slice(0, 140) : text;
  } else if (msg.covered_by_turn_id) {
    tag.removeAttribute('data-cooldown-wake-at');
    tag.textContent = tr('已合并回复', 'Answered together');
  } else if (msg.queued_while_running && ['working', 'replied'].includes(state)) {
    tag.removeAttribute('data-cooldown-wake-at');
    tag.classList.remove('warn');
    tag.classList.add('ok');
    tag.textContent = state === 'working' ? tr('已接单', 'Accepted') : tr('已回复', 'Replied');
  }
}

export function progressLabel(p, tr) {
  if (!p?.started_at || !p.last_progress_at) return '';
  const seconds = ms => (ms < 10000 ? (ms / 1000).toFixed(1) : Math.round(ms / 1000)) + tr(' 秒', 's');
  const elapsed = at => seconds(Math.max(0, Date.parse(at) - Date.parse(p.started_at)));
  const last = new Date(p.last_progress_at);
  if (!Number.isFinite(last.getTime()) || !Number.isFinite(Date.parse(p.started_at))) return '';
  const phase = {
    pickup: tr('已接单', 'Accepted'), progress: tr('正在执行', 'In progress'),
    waiting: tr('等待处理', 'Waiting for input'), draft: tr('正文草稿', 'Draft'),
  }[p.phase];
  return [phase, !p.finished_at && tr('上次进展 ', 'Last update ') + last.toLocaleTimeString(),
    p.first_progress_at && tr('首个进度 ', 'First update ') + elapsed(p.first_progress_at),
    p.first_body_at && tr('首段正文 ', 'First text ') + elapsed(p.first_body_at),
    p.max_silence_ms >= 1000 && tr('最长静默 ', 'Longest gap ') + seconds(p.max_silence_ms),
  ].filter(Boolean).join(' · ');
}

export function appendProgress(parent, p, tr) {
  if (p?.finished_at && Date.parse(p.finished_at) - Date.parse(p.started_at) < 60000) return;
  const text = progressLabel(p, tr);
  if (!text) return;
  const item = document.createElement('div');
  item.className = 'companion-progress';
  item.textContent = text;
  parent.appendChild(item);
}

export function stoppedDraftLabel(msg, tr) {
  if (msg.turn_status === 'awaiting_reply') return tr('草稿已保留 · 等待终稿', 'Draft saved · Awaiting final reply');
  if (msg.turn_status === 'expired') return tr('已过期 · 保留草稿', 'Expired · Partial draft');
  if (msg.turn_status === 'failed') return tr('执行失败 · 保留草稿', 'Failed · Partial draft');
  if (msg.turn_status === 'covered') return tr('已合并回复 · 历史草稿', 'Answered together · Earlier draft');
  if (msg.turn_status === 'interrupted') return tr('已停止 · 未完成的草稿', 'Stopped · Partial draft');
  if (msg.turn_status === 'timed_out') return tr('已超时 · 未完成的草稿', 'Timed out · Partial draft');
  return '';
}

export function isNativeApprovalHintText(text) {
  return NATIVE_APPROVAL_HINT_RE.test(String(text || ''));
}

export function isNativeApprovalHintRun(run) {
  if (!run || typeof run !== 'object') return false;
  const active = run.status === 'running'
    || run.status === 'waiting_input'
    || run.status === 'waiting_human'
    || ['working', 'thinking', 'dispatched', 'waiting_human', 'waiting_input'].includes(run.state);
  if (!active) return false;
  return Boolean(run.approval_hint)
    || isNativeApprovalHintText(run.step_detail)
    || isNativeApprovalHintText(run.status_text);
}

export function isNativeApprovalConfirmedRun(run, nowMs = Date.now()) {
  if (!isNativeApprovalHintRun(run)) return false;
  if (run.approval_confirmed === true) return true;
  if (run.approval_confirmed === false) return false;
  const rawTs = run.approval_quiet_since || run.updated_at || run.started_at;
  const ms = typeof rawTs === 'number'
    ? (rawTs > 1e12 ? rawTs : rawTs * 1000)
    : Date.parse(String(rawTs || ''));
  return Number.isFinite(ms) && (nowMs - ms) >= NATIVE_APPROVAL_CONFIRM_MS;
}

export function createCompanionUploadQueue(limit = 2) {
  return new UploadQueue(limit);
}

export function extractClipboardFiles(clipboardData) {
  if (!clipboardData) return [];
  const items = [...(clipboardData.items || [])];
  const fromItems = items
    .filter((item) => item && item.kind === 'file')
    .map((item) => {
      try { return item.getAsFile(); } catch { return null; }
    })
    .filter(Boolean);
  if (fromItems.length) return fromItems;
  return [...(clipboardData.files || [])].filter(Boolean);
}

export function normalizeUploadFilename(file, tr) {
  const raw = String(file?.name || '').trim();
  if (raw) return raw;
  const type = String(file?.type || '').toLowerCase();
  const isImg = type.startsWith('image/');
  const ext = isImg ? `.${type.slice(6).replace('jpeg', 'jpg').replace(/[^a-z0-9]/g, '') || 'png'}` : '';
  const prefix = isImg ? tr('剪贴板图片', 'clipboard-image') : tr('粘贴的文件', 'pasted-file');
  return `${prefix}-${Date.now()}${ext}`;
}

export function formatAttachmentSize(bytes) {
  const value = Number(bytes) || 0;
  if (value < 1024) return `${value} B`;
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(0)} KB`;
  return `${(value / 1024 / 1024).toFixed(1)} MB`;
}

export function formatCompanionUploadError(err, tr) {
  const code = String(err?.code || err?.error || '').toUpperCase();
  const status = Number(err?.status || 0);
  const raw = String(err?.message || '').trim();
  const limitMb = Math.round(MAX_COMPANION_UPLOAD_BYTES / 1024 / 1024);
  if (err?.name === 'AbortError') return tr('上传已取消', 'Upload cancelled');
  if (status === 413 || code === 'FILE_TOO_LARGE' || /HTTP\s*413|FILE_TOO_LARGE/i.test(raw)) {
    return tr(`文件过大（单文件上限 ${limitMb} MB）`, `File too large (max ${limitMb} MB)`);
  }
  if (status === 401 || /AUTH_REQUIRED|HTTP\s*401/i.test(raw)) {
    return tr('登录状态已过期，请刷新重登', 'Session expired; refresh to sign in');
  }
  if (status === 504 || code === 'UPLOAD_TIMEOUT' || /timeout/i.test(raw)) {
    return tr('上传超时，请重试', 'Upload timed out; retry');
  }
  if (status === 502 || status === 503 || /HTTP\s*50[23]/i.test(raw)) {
    return tr('服务暂时不可用，请重试', 'Service temporarily unavailable; retry');
  }
  if (code === 'UPLOAD_CONNECTION_FAILED' || /network error/i.test(raw)) {
    return tr('网络连接中断，请重试', 'Network error; retry');
  }
  return raw || tr('上传失败', 'Upload failed');
}

export function attachmentStatusLabel(att, tr) {
  if (att.uploadStatus === 'queued') {
    return tr('排队中', 'Queued');
  }
  if (att.uploadStatus === 'uploading') {
    const pct = Math.max(0, Math.min(99, Math.round((att.uploadProgress || 0) * 100)));
    return tr(`上传中 ${pct}%`, `Uploading ${pct}%`);
  }
  if (att.uploadStatus === 'error') {
    return att.uploadError || tr('上传失败', 'Upload failed');
  }
  return att.size ? formatAttachmentSize(att.size) : tr('已上传', 'Uploaded');
}

export function uploadCompanionAttachment({
  url,
  file,
  entry,
  onProgress,
  timeoutMs = 150_000,
  tr = (zh) => zh,
  xhrFactory = () => new XMLHttpRequest(),
}) {
  if (entry?._cancelled) {
    const err = new Error('Upload cancelled');
    err.name = 'AbortError';
    return Promise.reject(err);
  }
  const filename = String(entry?.name || file?.name || 'upload.bin').trim() || 'upload.bin';
  const mime = String(entry?.mime || file?.type || 'application/octet-stream').trim() || 'application/octet-stream';
  return new Promise((resolve, reject) => {
    const xhr = xhrFactory();
    if (entry) entry._xhr = xhr;
    xhr.open('POST', url, true);
    xhr.withCredentials = true;
    xhr.timeout = timeoutMs;
    xhr.setRequestHeader('Content-Type', mime);
    xhr.setRequestHeader('X-CWEB-Filename', encodeURIComponent(filename));
    xhr.upload.onprogress = (e) => {
      if (e.lengthComputable && e.total > 0) {
        onProgress?.(Math.min(0.99, e.loaded / e.total));
      }
    };
    xhr.onload = () => {
      if (entry) entry._xhr = null;
      let data = {};
      try { data = JSON.parse(xhr.responseText || '{}'); } catch { data = {}; }
      if (xhr.status >= 200 && xhr.status < 300 && data.attachment) {
        onProgress?.(1);
        resolve(data.attachment);
      } else {
        const err = Object.assign(new Error(data.error || `HTTP ${xhr.status}`), {
          status: xhr.status,
          code: data.error || '',
          body: data,
        });
        err.message = formatCompanionUploadError(err, tr);
        reject(err);
      }
    };
    xhr.onerror = () => {
      if (entry) entry._xhr = null;
      const err = Object.assign(new Error('Network error'), { code: 'UPLOAD_CONNECTION_FAILED', status: 0 });
      err.message = formatCompanionUploadError(err, tr);
      reject(err);
    };
    xhr.ontimeout = () => {
      if (entry) entry._xhr = null;
      const err = Object.assign(new Error('Upload timed out'), { code: 'UPLOAD_TIMEOUT', status: 504 });
      err.message = formatCompanionUploadError(err, tr);
      reject(err);
    };
    xhr.onabort = () => {
      if (entry) entry._xhr = null;
      const err = new Error('Upload cancelled');
      err.name = 'AbortError';
      reject(err);
    };
    try {
      xhr.send(file);
    } catch (sendErr) {
      if (entry) entry._xhr = null;
      reject(sendErr);
    }
  });
}

export function resizeCompanionTextarea(inputEl, maxHeight = MAX_TEXTAREA_HEIGHT) {
  if (!inputEl) return;
  inputEl.style.height = 'auto';
  inputEl.style.height = inputEl.value ? `${Math.min(maxHeight, inputEl.scrollHeight)}px` : '';
}

export function mergeRestoredDraftText(inputEl, restoredText, { focus = true, maxHeight = MAX_TEXTAREA_HEIGHT } = {}) {
  if (!inputEl) return;
  const clean = String(restoredText || '').trim();
  const current = String(inputEl.value || '').trim();
  if (clean && !current.includes(clean)) {
    inputEl.value = [clean, current].filter(Boolean).join('\n\n');
  }
  resizeCompanionTextarea(inputEl, maxHeight);
  if (focus) {
    try {
      inputEl.focus();
      const end = inputEl.value.length;
      inputEl.setSelectionRange?.(end, end);
    } catch {}
  }
}

export function createCompanionDraftStore(companion, storage = globalThis.localStorage) {
  const prefix = `cweb_companion_draft_v1:${String(companion || 'companion')}:`;
  const textMem = new Map();
  const attMem = new Map();

  function tidKey(tid) {
    return encodeURIComponent(String(tid || 'main'));
  }

  function sanitizePersistedAttachments(items) {
    if (!Array.isArray(items)) return [];
    return items
      .filter((a) => a && typeof a === 'object' && typeof a.stored_name === 'string' && a.stored_name && a.uploadStatus !== 'error' && a.uploadStatus !== 'uploading' && a.uploadStatus !== 'queued')
      .slice(0, MAX_COMPANION_ATTACHMENTS)
      .map((a) => ({
        name: String(a.name || a.stored_name),
        stored_name: String(a.stored_name),
        mime: String(a.mime || 'application/octet-stream'),
        size: Number(a.size) || 0,
        is_image: Boolean(a.is_image || String(a.mime || '').toLowerCase().startsWith('image/')),
        ...(a.url ? { url: String(a.url) } : {}),
        uploadStatus: 'uploaded',
        uploadProgress: 1,
        uploadError: '',
      }));
  }

  function readText(tid) {
    const k = tidKey(tid);
    if (textMem.has(k)) return textMem.get(k);
    try {
      const val = String(storage?.getItem(`${prefix}${k}`) || '');
      textMem.set(k, val);
      return val;
    } catch {
      return '';
    }
  }

  function saveText(tid, text) {
    const k = tidKey(tid);
    const val = String(text || '');
    textMem.set(k, val);
    try {
      if (val) storage?.setItem(`${prefix}${k}`, val);
      else storage?.removeItem(`${prefix}${k}`);
    } catch {}
  }

  function readAttachments(tid) {
    const k = tidKey(tid);
    if (attMem.has(k)) return attMem.get(k);
    try {
      const parsed = JSON.parse(storage?.getItem(`${prefix}${k}:attachments`) || '[]');
      const ready = sanitizePersistedAttachments(parsed);
      attMem.set(k, ready);
      return ready;
    } catch {
      return [];
    }
  }

  function saveAttachments(tid, items) {
    const k = tidKey(tid);
    const live = Array.isArray(items) ? items : [];
    attMem.set(k, live);
    const persisted = sanitizePersistedAttachments(live);
    try {
      if (persisted.length) storage?.setItem(`${prefix}${k}:attachments`, JSON.stringify(persisted));
      else storage?.removeItem(`${prefix}${k}:attachments`);
    } catch {}
  }

  function clear(tid) {
    const k = tidKey(tid);
    textMem.delete(k);
    attMem.delete(k);
    try {
      storage?.removeItem(`${prefix}${k}`);
      storage?.removeItem(`${prefix}${k}:attachments`);
    } catch {}
  }

  return { readText, saveText, readAttachments, saveAttachments, clear };
}

export function bindSendPointerGuard(el) {
  if (!el) return;
  el.addEventListener('pointerdown', (e) => {
    if (!el.disabled && (e.pointerType !== 'mouse' || e.button === 0)) {
      e.preventDefault();
    }
  });
}

export function companionDispatchNotice(result, tr) {
  if (result?.pending) return tr('当前轮次暂时无法接收补充，消息仍在队列中', 'This turn cannot accept a follow-up yet. Your message is still queued.');
  return result?.steered
    ? tr('补充指令已发给当前轮次，等待同步', 'Direction sent to this turn, awaiting sync')
    : tr('已立即发送排队消息', 'Sent queued message now');
}

// The personal topic delegates clicks to its tray. The workspace injects its
// delivery handlers so acknowledgements stay in the cross-engine ledger.
export function appendQueueActions(host, { itemId, tr, running, pending, blocked, onAction }) {
  const labels = [
    ['dispatch', running ? tr('立即转向', 'Steer') : tr('立即发送', 'Send now'),
      running ? tr('追加到当前轮次，下一次进度更新时同步', 'Add to this turn at its next progress update') : tr('立即发送此排队消息', 'Send this queued message now')],
    ['edit', tr('编辑', 'Edit'), tr('将排队消息移回输入框', 'Move queued message back to composer')],
    ['cancel', tr('取消', 'Cancel'), tr('取消排队', 'Remove queued message')],
  ];
  const classes = onAction
    ? ['primary queue-send-now-button', 'queue-edit-button', 'subtle queue-cancel-button']
    : ['is-primary', '', 'is-subtle'];
  labels.forEach(([action, text, title], i) => {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = ((onAction ? 'queue-action-button ' : 'companion-queue-btn ') + classes[i]).trim();
    button.textContent = text;
    button.title = title;
    button.dataset.queueAction = action;
    button.dataset.queueId = itemId;
    button.disabled = pending || (action === 'dispatch' && blocked);
    if (onAction) button.onclick = () => onAction(action);
    host.append(button);
  });
}

export function createCompanionQueue({
  containerEl,
  queueUrl,
  apiJson,
  getThreadId,
  isRunning,
  isBlocked = () => false,
  onDispatched,
  onRestoreDraft,
  onToast = () => {},
  tr,
}) {
  const queuesByThread = new Map();
  const pendingActionIds = new Set();

  function tidKey(tid = getThreadId()) {
    return String(tid || 'main');
  }

  function getList(tid = getThreadId()) {
    const key = tidKey(tid);
    if (!queuesByThread.has(key)) queuesByThread.set(key, []);
    return queuesByThread.get(key);
  }

  function setThreadQueue(tid, list) {
    const key = tidKey(tid);
    const normalized = Array.isArray(list) ? list.filter((it) => it && typeof it === 'object') : [];
    if (normalized.length) queuesByThread.set(key, normalized);
    else queuesByThread.delete(key);
    if (key === tidKey()) render();
  }

  function setAllQueues(map) {
    if (!map || typeof map !== 'object') return;
    queuesByThread.clear();
    for (const [tid, list] of Object.entries(map)) {
      if (Array.isArray(list) && list.length) {
        queuesByThread.set(String(tid), list.filter((it) => it && typeof it === 'object'));
      }
    }
    render();
  }

  function escapeHtml(s) {
    return String(s || '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function render() {
    if (!containerEl) return;
    const tid = tidKey();
    const list = getList(tid);
    if (!list.length) {
      containerEl.hidden = true;
      containerEl.innerHTML = '';
      return;
    }
    const running = Boolean(isRunning());
    const blocked = Boolean(isBlocked());
    const multi = list.length > 1;
    const headerText = running
      ? tr(`已排队 ${list.length} 条 · 回复完成后服务端自动发出`, `Queued (${list.length}) · Server auto-sends when reply finishes`)
      : tr(`待发送队列（${list.length}）· 服务端即将发出`, `Queued (${list.length}) · Ready to send`);

    containerEl.innerHTML = `
      <div class="companion-queue-header">
        <span class="companion-queue-title">${escapeHtml(headerText)}</span>
      </div>
      <div class="companion-queue-list">
        ${list.map((it, idx) => {
          const itemId = String(it.id || '');
          const isPending = Boolean(it._optimistic || pendingActionIds.has(itemId));
          const attCount = it.attachments?.length || 0;
          const preview = it.text || (attCount ? tr(`[${attCount} 个附件]`, `[${attCount} attachment(s)]`) : '');
          const attBadge = it.text && attCount
            ? `<span class="companion-queue-att">+${attCount} 📎</span>`
            : '';
          const badgeText = isPending
            ? tr('确认中…', 'Confirming…')
            : (multi ? tr(`#${idx + 1} 排队中`, `#${idx + 1} Queued`) : tr('排队中', 'Queued'));
          return `
            <div class="companion-queue-item" data-queue-id="${escapeHtml(itemId)}">
              <div class="companion-queue-copy" data-queue-action="edit" data-queue-id="${escapeHtml(itemId)}" title="${escapeHtml(tr('点击编辑排队消息', 'Click to edit queued message'))}"${isPending ? ' aria-disabled="true"' : ''}>
                <span class="companion-queue-badge">${escapeHtml(badgeText)}</span>
                <span class="companion-queue-text">${escapeHtml(preview)}${attBadge}</span>
              </div>
              <div class="companion-queue-actions"></div>
            </div>
          `;
        }).join('')}
      </div>
    `;
    containerEl.querySelectorAll('.companion-queue-actions').forEach((host, i) => {
      const item = list[i];
      const itemId = String(item.id || '');
      appendQueueActions(host, { itemId, tr, running, blocked, pending: Boolean(item._optimistic || pendingActionIds.has(itemId)) });
    });
    containerEl.hidden = false;
  }

  async function enqueue({ threadId = getThreadId(), text = '', attachments = [] }) {
    const tid = tidKey(threadId);
    const cleanText = String(text || '').trim();
    const cleanAtts = Array.isArray(attachments)
      ? attachments.map((a) => ({
          name: a.name,
          stored_name: a.stored_name,
          mime: a.mime,
          size: a.size,
          is_image: Boolean(a.is_image || String(a.mime || '').toLowerCase().startsWith('image/')),
          ...(a.url ? { url: a.url } : {}),
        })).filter((a) => a.stored_name)
      : [];
    if (!cleanText && !cleanAtts.length) return null;

    const clientId = `q_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
    const optimistic = {
      id: clientId,
      thread_id: tid,
      text: cleanText,
      attachments: cleanAtts,
      created_at: new Date().toISOString(),
      _optimistic: true,
    };
    const list = getList(tid);
    list.push(optimistic);
    if (tid === tidKey()) render();

    try {
      const res = await apiJson(queueUrl, {
        method: 'POST',
        body: JSON.stringify({
          thread_id: tid,
          id: clientId,
          text: cleanText,
          attachments: cleanAtts,
        }),
      });
      if (Array.isArray(res?.queue)) {
        setThreadQueue(tid, res.queue);
      } else {
        optimistic._optimistic = false;
        if (tid === tidKey()) render();
      }
      onToast(tr('已加入待发队列，回复完成后服务端自动发送', 'Added to server queue; auto-sends when reply finishes'));
      return res?.item || optimistic;
    } catch (err) {
      const cur = getList(tid);
      const idx = cur.findIndex((it) => it.id === clientId);
      if (idx >= 0) cur.splice(idx, 1);
      if (!cur.length) queuesByThread.delete(tid);
      if (tid === tidKey()) render();
      throw err;
    }
  }

  async function handleAction(action, itemId) {
    if (!itemId || pendingActionIds.has(itemId)) return;
    const tid = tidKey();
    const list = getList(tid);
    const found = list.find((it) => String(it.id) === itemId);
    if (!found || found._optimistic) return;
    pendingActionIds.add(itemId);
    render();
    try {
      if (action === 'cancel' || action === 'edit') {
        const qs = `thread_id=${encodeURIComponent(tid)}&id=${encodeURIComponent(itemId)}`;
        const res = await apiJson(`${queueUrl}?${qs}`, { method: 'DELETE' });
        if (Array.isArray(res?.queue)) setThreadQueue(tid, res.queue);
        const restored = (Array.isArray(res?.removed) && res.removed[0]) || found;
        if (action === 'edit') {
          onRestoreDraft?.(restored);
          onToast(tr('已将排队消息移回输入框编辑', 'Moved queued message back to composer'));
        } else {
          onToast(tr('已取消排队消息', 'Removed queued message'));
        }
        return;
      }
      if (action === 'dispatch') {
        if (isBlocked()) {
          onToast(tr('请先处理上方的审批确认卡片，再发送消息', 'Resolve the pending approval card above first'), 'error');
          return;
        }
        const res = await apiJson(queueUrl, {
          method: 'POST',
          body: JSON.stringify({ action: 'dispatch', thread_id: tid, id: itemId }),
        });
        if (Array.isArray(res?.queue)) setThreadQueue(tid, res.queue);
        await onDispatched?.(res, { threadId: tid, item: found });
        onToast(companionDispatchNotice(res, tr));
      }
    } catch (err) {
      onToast(err?.message || tr('操作失败', 'Action failed'), 'error');
    } finally {
      pendingActionIds.delete(itemId);
      render();
    }
  }

  containerEl?.addEventListener('pointerdown', (e) => {
    if (e.target?.closest?.('[data-queue-action]') && (e.pointerType !== 'mouse' || e.button === 0)) {
      e.preventDefault();
    }
  });

  containerEl?.addEventListener('click', (e) => {
    const target = e.target?.closest?.('[data-queue-action]');
    if (!target) return;
    if (target.disabled || target.getAttribute('aria-disabled') === 'true') return;
    const action = target.getAttribute('data-queue-action');
    const id = target.getAttribute('data-queue-id');
    void handleAction(action, id);
  });

  return {
    enqueue,
    render,
    setThreadQueue,
    setAllQueues,
    count: (tid) => getList(tid).length,
    getList: (tid) => [...getList(tid)],
  };
}

export function renderCompanionAttachmentTray({
  containerEl,
  attachments,
  hideMode = 'hiddenAttr',
  chipClass = 'dots-att-chip',
  mediaUrlFor,
  onRemove,
  onRetry,
  tr,
}) {
  if (!containerEl) return;
  containerEl.replaceChildren();
  const empty = !attachments.length;
  if (hideMode === 'hiddenClass') {
    containerEl.classList.toggle('hidden', empty);
  } else {
    containerEl.hidden = empty;
  }
  if (empty) return;

  attachments.forEach((att, idx) => {
    const chip = document.createElement('div');
    chip.className = `${chipClass} companion-att-chip`;
    chip.dataset.status = att.uploadStatus || 'uploaded';

    const isImg = Boolean(att.is_image || String(att.mime || '').toLowerCase().startsWith('image/'));
    const previewSrc = att.previewUrl || (isImg ? mediaUrlFor(att) : '');
    if (previewSrc) {
      const img = document.createElement('img');
      img.src = previewSrc;
      img.alt = att.name || '';
      chip.appendChild(img);
    }

    const copy = document.createElement('span');
    copy.className = 'companion-att-copy';
    const nameEl = document.createElement('span');
    nameEl.className = 'companion-att-name';
    nameEl.textContent = isImg ? (att.name || 'image') : `📎 ${att.name || 'file'}`;
    const metaEl = document.createElement('small');
    metaEl.className = 'companion-att-meta';
    metaEl.textContent = attachmentStatusLabel(att, tr);
    copy.append(nameEl, metaEl);
    att._metaEl = metaEl;

    if (att.uploadStatus === 'uploading' || att.uploadStatus === 'queued') {
      const track = document.createElement('span');
      track.className = 'companion-att-progress';
      const fill = document.createElement('span');
      fill.className = 'companion-att-progress-fill';
      fill.style.width = `${Math.round((att.uploadProgress || 0) * 100)}%`;
      track.appendChild(fill);
      copy.appendChild(track);
      att._fillEl = fill;
    } else {
      att._fillEl = null;
    }

    chip.appendChild(copy);

    if (att.uploadStatus === 'error' && att._file && onRetry) {
      const retry = document.createElement('button');
      retry.type = 'button';
      retry.className = 'companion-att-retry';
      retry.textContent = tr('重试', 'Retry');
      retry.addEventListener('click', () => onRetry(att));
      chip.appendChild(retry);
    }

    const rm = document.createElement('button');
    rm.type = 'button';
    rm.className = 'companion-att-remove';
    rm.setAttribute('aria-label', tr('移除附件', 'Remove attachment'));
    rm.textContent = '×';
    rm.addEventListener('click', () => {
      att._cancelled = true;
      try { att._xhr?.abort(); } catch {}
      if (att.previewUrl?.startsWith?.('blob:')) {
        try { URL.revokeObjectURL(att.previewUrl); } catch {}
      }
      onRemove(idx, att);
    });
    chip.appendChild(rm);
    containerEl.appendChild(chip);
  });
}

export function createCompanionUploader({
  provider, tr, toast, getThreadId, getAttachments, renderAttachments, saveCurrentDraft, draftStore,
}) {
  const uploadQueue = createCompanionUploadQueue();
  function runUploadEntry(entry) {
    entry.uploadStatus = 'queued';
    entry.uploadProgress = 0;
    entry.uploadError = '';
    entry._cancelled = false;
    renderAttachments();
    const task = uploadQueue.run(async () => {
      if (entry._cancelled) return;
      entry.uploadStatus = 'uploading';
      if ((entry._threadId || getThreadId()) === getThreadId()) renderAttachments();
      const uploaded = await uploadCompanionAttachment({
        url: '/api/' + provider + '/upload',
        file: entry._file,
        entry,
        tr,
        onProgress: (fraction) => {
          entry.uploadProgress = fraction;
          if (entry._fillEl) entry._fillEl.style.width = `${Math.round(fraction * 100)}%`;
          if (entry._metaEl) entry._metaEl.textContent = attachmentStatusLabel(entry, tr);
        },
      });
      if (entry._cancelled) return;
      Object.assign(entry, uploaded, { uploadStatus: 'uploaded', uploadProgress: 1, uploadError: '' });
      const ownerTid = entry._threadId || getThreadId();
      if (ownerTid === getThreadId()) {
        renderAttachments();
        draftStore.saveAttachments(ownerTid, getAttachments());
      } else {
        draftStore.saveAttachments(ownerTid, draftStore.readAttachments(ownerTid));
      }
    }).catch((err) => {
      if (entry._cancelled || err?.name === 'AbortError') return;
      entry.uploadStatus = 'error';
      entry.uploadError = formatCompanionUploadError(err, tr);
      if ((entry._threadId || getThreadId()) === getThreadId()) renderAttachments();
      toast(entry.uploadError, 'error');
    }).finally(() => {
      if (entry._uploadPromise === task) entry._uploadPromise = null;
    });
    entry._uploadPromise = task;
    return task;
  }

  function addFiles(fileList) {
    const files = [...(fileList || [])].filter(Boolean);
    if (!files.length) return 0;
    const added = [];
    for (const file of selectCompanionFiles(files, getAttachments(), tr, toast)) {
      const isImg = /^image\//i.test(String(file.type || ''));
      let previewUrl = '';
      if (isImg && globalThis.URL?.createObjectURL) {
        try { previewUrl = URL.createObjectURL(file); } catch {}
      }
      const entry = {
        name: normalizeUploadFilename(file, tr),
        mime: file.type || 'application/octet-stream',
        size: Number(file.size || 0),
        is_image: isImg,
        previewUrl,
        uploadStatus: 'queued',
        uploadProgress: 0,
        uploadError: '',
        _file: file,
        _threadId: getThreadId(),
      };
      getAttachments().push(entry);
      added.push(entry);
    }
    if (!added.length) return 0;
    renderAttachments();
    saveCurrentDraft();
    for (const entry of added) {
      void runUploadEntry(entry);
    }
    return added.length;
  }

  return { addFiles, runUploadEntry };
}
