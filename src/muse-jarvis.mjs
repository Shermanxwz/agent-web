import { approvalDelay, approvalTurn, markApproval, notifyOwnerWait } from './companions/approval.mjs';
const isInternalBridgeThread = (tid) => /^cweb_/i.test(String(tid || '').trim());
function stripInternalBridgeMap(obj) {
  if (!obj || typeof obj !== 'object') return {};
  const out = {};
  for (const [k, v] of Object.entries(obj)) {
    if (!isInternalBridgeThread(k)) out[k] = v;
  }
  return out;
}
// Compliant HTTP/SSE/media/push/usage bridge connecting Codex Web (Muse)
// to the official codex-web-muse-mcp (OAuth 2.0 Custom Connector + Blind-Doorbell Hook) service.
// Disabled cleanly when config.museBaseUrl or config.museApiKey is unset.

import {
  MAX_COMPANION_UPLOAD_BYTES,
  NATIVE_APPROVAL_CONFIRM_MS,
  isNativeApprovalHintConfirmed,
  isNativeApprovalHintText,
  readCompanionUploadPayload,
} from './companions/constants.mjs';

const SAFE_MEDIA_NAME = /^[A-Za-z0-9._-]{1,160}$/;
const SAFE_THREAD_ID = /^[A-Za-z0-9_-]{1,80}$/;

function toUnixSec(isoOrNum) {
  if (typeof isoOrNum === 'number' && Number.isFinite(isoOrNum)) {
    return isoOrNum > 1e12 ? Math.floor(isoOrNum / 1000) : Math.floor(isoOrNum);
  }
  const ms = Date.parse(String(isoOrNum || ''));
  return Number.isFinite(ms) ? Math.floor(ms / 1000) : Math.floor(Date.now() / 1000);
}

function parseDataUrl(dataUrl, idx = 0, explicitName = '') {
  const m = /^data:([^;,]+);base64,(.+)$/i.exec(String(dataUrl || '').trim());
  if (!m) return null;
  const mime = m[1].toLowerCase().trim();
  const data_base64 = m[2].trim();
  const extMap = {
    'image/png': 'png',
    'image/jpeg': 'jpg',
    'image/webp': 'webp',
    'image/gif': 'gif',
    'application/pdf': 'pdf',
    'text/plain': 'txt',
    'application/json': 'json',
    'text/markdown': 'md',
  };
  const ext = extMap[mime] || 'bin';
  const cleanName = String(explicitName || '').trim().slice(0, 160);
  return { name: cleanName || `upload_${idx + 1}.${ext}`, mime, data_base64 };
}

function mapInteractionToJarvis(item, cloudBrowserUrl = '') {
  if (!item || typeof item !== 'object' || !item.id) return null;
  const rawButtons = Array.isArray(item.buttons) ? item.buttons : (Array.isArray(item.actions) ? item.actions : []);
  const kind = String(item.kind || 'approval');
  let targetUrl = String(item.url || '').trim();
  if (kind === 'takeover' && cloudBrowserUrl && (!targetUrl || targetUrl === 'https://muse.ai/' || targetUrl === 'https://muse.ai')) {
    targetUrl = cloudBrowserUrl;
  }
  return {
    id: String(item.id),
    kind,
    blocking: Boolean(item.blocking),
    thread_id: String(item.thread_id || 'main'),
    turn_id: String(item.turn_id || ''),
    title: String(item.title || '需要你的确认'),
    description: String(item.description || ''),
    url: targetUrl || '',
    status: String(item.status || 'pending'),
    buttons: rawButtons
      .filter((b) => b && typeof b === 'object' && b.label)
      .map((b, idx) => ({
        id: String(b.id || `btn_${idx}`),
        label: String(b.label),
        tone: String(b.tone || 'default'),
      })),
  };
}

function mapAttachmentsList(msg) {
  if (!Array.isArray(msg?.attachments)) return [];
  return msg.attachments
    .filter((a) => a && a.stored_name && SAFE_MEDIA_NAME.test(String(a.stored_name)))
    .map((a) => {
      const mime = String(a.mime || 'application/octet-stream').toLowerCase();
      return {
        name: String(a.name || a.stored_name),
        stored_name: String(a.stored_name),
        mime,
        size: Number(a.size) || 0,
        is_image: mime.startsWith('image/'),
        url: `/api/muse/media/${encodeURIComponent(String(a.stored_name))}`,
      };
    });
}

function mapMediaList(msg) {
  const out = [];
  if (Array.isArray(msg?.media)) {
    for (const m of msg.media) {
      if (!m?.url) continue;
      out.push({
        kind: m.kind === 'video' ? 'video' : (m.kind === 'file' ? 'file' : 'image'),
        url: String(m.url),
        name: String(m.caption || m.name || 'muse-media'),
      });
    }
  }
  for (const a of mapAttachmentsList(msg)) {
    if (a.is_image) {
      out.push({
        kind: 'image',
        url: a.url,
        name: a.name,
      });
    }
  }
  return out;
}

function mapLinksList(msg) {
  if (!Array.isArray(msg?.links)) return [];
  return msg.links
    .filter((l) => l && typeof l.url === 'string' && /^(?:https?:\/\/|\/api\/flow\/outputs\/)/i.test(l.url.trim()))
    .map((l) => ({
      label: String(l.label || l.title || l.url).trim(),
      url: String(l.url).trim(),
    }));
}

function mapFollowupsList(msg) {
  if (!Array.isArray(msg?.followups)) return [];
  return msg.followups
    .map((f) => {
      if (typeof f === 'string') {
        const s = f.trim();
        return s ? { label: s, prompt: s } : null;
      }
      if (f && typeof f === 'object' && typeof f.label === 'string') {
        const lbl = f.label.trim();
        return lbl ? { label: lbl, prompt: String(f.prompt || lbl).trim() } : null;
      }
      return null;
    })
    .filter(Boolean);
}

function mapMessageToJarvis(msg) {
  const attachments = mapAttachmentsList(msg);
  const media = mapMediaList(msg);
  const isFinal = msg.final !== false;
  return {
    id: String(msg.id || ''),
    thread_id: String(msg.thread_id || 'main'),
    turn_id: String(msg.turn_id || ''),
    role: msg.role === 'user' ? 'user' : 'assistant',
    content: String(msg.content || ''),
    media,
    attachments,
    links: mapLinksList(msg),
    followups: mapFollowupsList(msg),
    images_count: attachments.length,
    created_at: toUnixSec(msg.created_at),
    updated_at: toUnixSec(msg.updated_at || msg.created_at),
    revision_ms: Date.parse(msg.updated_at || msg.created_at) || undefined,
    picked_up_at: msg.picked_up_at ? toUnixSec(msg.picked_up_at) : null,
    proactive: Boolean(msg.proactive),
    source_label: String(msg.source_label || ''),
    final: isFinal,
    streaming: msg.role === 'assistant' && !isFinal && !['interrupted', 'timed_out', 'expired', 'failed', 'covered', 'awaiting_reply'].includes(msg.turn_status),
    ...(msg.covered_turn_ids ? { covered_turn_ids: msg.covered_turn_ids } : {}),
    ...(msg.covered_by_turn_id ? { covered_by_turn_id: msg.covered_by_turn_id } : {}),
    ...(msg.progress ? { progress: msg.progress } : {}),
    ...(msg.failure_reason ? { failure_reason: msg.failure_reason } : {}),
    ...(msg.queued_while_running ? { queued_while_running: true } : {}),
    turn_status: String(msg.turn_status || ''),
    origin: String(msg.origin || 'owner'),
    sender: String(msg.sender || ''),
    task_id: String(msg.task_id || ''),
  };
}

function mapRunToJarvis(run, seq = 1, partialText = '', media = [], { approvalConfirmed = undefined, confirmDelayMs = NATIVE_APPROVAL_CONFIRM_MS, speculativeApprovalHints = false } = {}) {
  if (!run || typeof run !== 'object' || !run.turn_id) return null;
  const tid = String(run.thread_id || 'main');
  const steps = Array.isArray(run.steps)
    ? run.steps
        .filter((s) => s && typeof s.text === 'string' && s.text.trim())
        .slice(-12)
        .map((s) => ({ text: s.text.trim(), at: s.at || null }))
    : [];
  const stepDetail = String(run.phase || '处理中…');
  const status = String(run.status || 'running');
  const hasRealCard = (status === 'running' || status === 'waiting_input') && Boolean(run.approval_card);
  const approvalHint = hasRealCard
    || (speculativeApprovalHints && (status === 'running' || status === 'waiting_input') && (Boolean(run.approval_hint) || isNativeApprovalHintText(stepDetail)));
  const resolvedConfirmed = hasRealCard ? true : approvalHint
    ? (typeof approvalConfirmed === 'boolean'
      ? approvalConfirmed
      : isNativeApprovalHintConfirmed({
          status,
          step_detail: stepDetail,
          approval_hint: approvalHint,
          approval_confirmed: run.approval_confirmed,
          approval_quiet_since: run.approval_quiet_since,
          updated_at: run.updated_at || run.started_at,
        }, Date.now(), confirmDelayMs))
    : false;
  return {
    run_id: String(run.turn_id),
    ...(run.progress ? { progress: run.progress } : {}),
    turn_id: String(run.turn_id),
    thread_id: tid,
    thread_url: 'https://muse.ai/',
    status,
    seq,
    step_detail: stepDetail,
    waiting_owner: run.waiting_owner,
    approval_hint: approvalHint,
    approval_confirmed: resolvedConfirmed,
    approval_episode: run.approval_episode,
    approval_target: run.approval_target,
    approval_quiet_since: run.approval_quiet_since,
    steps,
    partial_text: String(partialText || ''),
    media: Array.isArray(media) ? media : [],
    started_at: toUnixSec(run.started_at),
    updated_at: toUnixSec(run.updated_at || run.started_at),
  };
}

function mapThreadToJarvis(t) {
  const id = String(t?.id || 'main');
  return {
    id,
    title: String(t?.title || (id === 'main' ? '主对话' : id)),
    is_main: id === 'main',
    url: 'https://muse.ai/',
    updated_at: toUnixSec(t?.updatedAt || t?.updated_at),
    unread_count: Number(t?.unreadCount || 0),
    unread_proactive_count: Number(t?.unreadProactiveCount || 0),
    message_count: Number(t?.messageCount || 0),
    pending_interactions: Number(t?.pendingInteractions || 0),
    pending_user_turns: Number(t?.pendingUserTurns || 0),
    active_run: t?.activeRun ? mapRunToJarvis(t.activeRun) : null,
  };
}

function formatMuseAccountLabel(doorbell = null) {
  const hookPollOnline = Boolean(doorbell?.hookPollOnline ?? doorbell?.online);
  const mcpActive = Boolean(doorbell?.mcpActive);
  if (hookPollOnline) return '官方 MCP · Hook 在线';
  if (mcpActive) return '官方 MCP · 任务执行中';
  return '官方 MCP · 等待 Hook';
}

function mapUsageToPlatform(usage, doorbell = null) {
  const hookOnline = Boolean(doorbell?.online);
  const mcpActive = Boolean(doorbell?.mcpActive);
  const hookPollOnline = Boolean(doorbell?.hookPollOnline ?? doorbell?.online);
  const accountLabel = formatMuseAccountLabel(doorbell);
  if (!usage || typeof usage !== 'object') {
    return {
      authenticated: hookOnline,
      hookOnline,
      mcpActive,
      hookPollOnline,
      mode: 'mcp',
      plan: 'Muse',
      hasSubscription: false,
      accountLabel,
      windows: [],
      weeklyReset: null,
      resetPassed: false,
      extraLeft: null,
      extraUsedPercent: null,
      extraExpires: null,
      source: 'subscription-status',
      stale: true,
      at: null,
    };
  }
  const measuredMs = Date.parse(usage.measured_at || usage.reported_at || '');
  const at = Number.isFinite(measuredMs) ? measuredMs : Date.now();
  const resetsMs = usage.weekly_resets_at ? Date.parse(usage.weekly_resets_at) : NaN;
  const resetPassed = Boolean(usage.reset_passed) || (Number.isFinite(resetsMs) && Date.now() >= resetsMs);
  const ageMs = Date.now() - at;
  const stale = resetPassed || ageMs > 24 * 60 * 60 * 1000;
  const hasWeekly = typeof usage.weekly_used_percent === 'number' && Number.isFinite(usage.weekly_used_percent);
  const windows = hasWeekly
    ? [{
        key: 'weekly',
        usedPercent: usage.weekly_used_percent,
        remainingPercent: typeof usage.weekly_remaining_percent === 'number' && Number.isFinite(usage.weekly_remaining_percent)
          ? usage.weekly_remaining_percent
          : Math.round((100 - usage.weekly_used_percent) * 100) / 100,
        resetsAt: Number.isFinite(resetsMs) ? resetsMs : null,
      }]
    : [];
  return {
    authenticated: true,
    hookOnline,
    mcpActive,
    hookPollOnline,
    mode: 'mcp',
    plan: String(usage.plan_name || (usage.has_subscription ? 'Muse' : 'Free')),
    hasSubscription: Boolean(usage.has_subscription),
    accountLabel,
    windows,
    weeklyReset: usage.weekly_resets_at || null,
    resetPassed,
    extraLeft: usage.additional_tokens_left || null,
    extraUsedPercent: typeof usage.additional_tokens_used_percent === 'number' ? usage.additional_tokens_used_percent : null,
    extraExpires: usage.additional_tokens_expires || null,
    source: String(usage.source || 'subscription-status'),
    note: usage.note || null,
    stale,
    at,
  };
}

function mapQueueItemToJarvis(item) {
  if (!item || typeof item !== 'object') return null;
  const attachments = Array.isArray(item.attachments)
    ? item.attachments.map((a) => {
        const mime = String(a?.mime || 'application/octet-stream').toLowerCase();
        return {
          name: String(a?.name || a?.stored_name || 'file'),
          stored_name: String(a?.stored_name || ''),
          mime: String(a?.mime || 'application/octet-stream'),
          size: Number(a?.size) || 0,
          is_image: Boolean(a?.is_image || mime.startsWith('image/')),
          ...(a?.stored_name ? { url: `/api/muse/media/${encodeURIComponent(String(a.stored_name))}` } : {}),
        };
      }).filter((a) => a.stored_name)
    : [];
  return {
    id: String(item.id || ''),
    thread_id: String(item.thread_id || 'main'),
    text: String(item.text || ''),
    attachments,
    created_at: item.created_at || new Date().toISOString(),
  };
}

function mapQueuesMapToJarvis(queues) {
  const out = {};
  if (!queues || typeof queues !== 'object') return out;
  for (const [tid, list] of Object.entries(queues)) {
    if (!Array.isArray(list) || !list.length) continue;
    const mapped = list.map(mapQueueItemToJarvis).filter(Boolean);
    if (mapped.length) out[tid] = mapped;
  }
  return out;
}

export function createMuseJarvisHandler({
  config,
  json,
  readJson,
  requireAuth,
  requireOrigin,
  secureHeaders,
  pushService = null,
  onEvent = null,
  fetchImpl = globalThis.fetch,
  companionsHub = null,
  approvalConfirmDelayMs = NATIVE_APPROVAL_CONFIRM_MS,
  speculativeApprovalHints = false,
}) {
  const localMuse = companionsHub?.muse?.enabled ? companionsHub.muse : null;
  const baseUrl = String(config.museBaseUrl || '').trim().replace(/\/+$/, '');
  const apiKey = String(config.museApiKey || '').trim();
  const label = String(config.museLabel || 'Muse').trim() || 'Muse';
  const cloudBrowserUrl = String(config.cloudBrowserUrl || '').trim();
  const enabled = Boolean(localMuse || (baseUrl && apiKey));

  let activeThreadId = 'main';
  let doorbellStatus = { seq: 0, online: false, hookPollOnline: false, mcpActive: false, activeWaiters: 0, lastPollAt: null, lastMcpActivityAt: null };
  let latestUsageRaw = null;
  let latestProfile = { name: label, handle: 'muse.ai', subtitle: 'Meta Muse 官方合规通道', statusNote: '' };
  let activeRunsByThread = {};
  let pendingInteractions = [];
  let eventSeq = 1;
  let proactiveCallback = null;
  let relayAbort = null;
  let relayTimer = null;
  let localUnsub = null;
  let stopped = false;

  const notifiedIds = new Set();
  const turnStreams = new Map();
  const approvalConfirmTimers = new Map();
  const confirmDelayMs = Math.max(0, Number(approvalConfirmDelayMs) || 0);

  function clearApprovalConfirmTimer(tid = null) {
    if (tid !== null && tid !== undefined) {
      const existing = approvalConfirmTimers.get(tid);
      if (existing) {
        clearTimeout(existing);
        approvalConfirmTimers.delete(tid);
      }
      return;
    }
    for (const timer of approvalConfirmTimers.values()) clearTimeout(timer);
    approvalConfirmTimers.clear();
  }

  function scheduleApprovalConfirm(tid, mapped) {
    clearApprovalConfirmTimer(tid);
    if (!mapped?.approval_hint) return;
    const stamp = mapped.updated_at || mapped.started_at;
    const expectedTurnId = mapped.turn_id;
    const confirmNow = () => {
      approvalConfirmTimers.delete(tid);
      if (stopped) return;
      const cur = activeRunsByThread[tid];
      if (!cur || (cur.status !== 'running' && cur.status !== 'waiting_input') || !cur.approval_hint) return;
      if (cur.turn_id !== expectedTurnId || (cur.updated_at || cur.started_at) !== stamp) return;
      const confirmed = { ...cur, approval_confirmed: true, seq: ++eventSeq };
      activeRunsByThread[tid] = confirmed;
      const streamCtx = turnStreams.get(confirmed.run_id);
      if (streamCtx) {
        writeStreamEvent(streamCtx, { type: 'status', detail: confirmed.step_detail, steps: confirmed.steps, approval_confirmed: true });
      }
      emitEvent({
        type: 'status',
        run_id: confirmed.run_id,
        thread_id: tid,
        detail: confirmed.step_detail,
        steps: confirmed.steps,
        run: confirmed,
        seq: confirmed.seq,
      });
      if (companionsHub?.unattendedReview?.() && companionsHub.reviewHistory?.handledHint('muse', confirmed)) return;
      const approvalKey = approvalTurn('muse', confirmed);
      if (rememberNotified(approvalKey.slice(0, approvalKey.lastIndexOf(':')))) {
        const lastStep = confirmed.steps.at(-1)?.text || '';
        const extra = lastStep && lastStep !== confirmed.step_detail ? `（${lastStep.slice(0, 30)}）` : '';
        sendPush({
          threadId: tid,
          turnRef: approvalKey,
          title: `${label} · 可能需要授权，请查看 OWeb 会话${extra}`,
        });
      }
    };
    if (confirmDelayMs === 0 || mapped.approval_confirmed) {
      confirmNow();
      return;
    }
    const timer = setTimeout(confirmNow, approvalDelay(mapped, confirmDelayMs));
    timer.unref?.();
    approvalConfirmTimers.set(tid, timer);
  }

  function rememberNotified(id) {
    if (!id || notifiedIds.has(id)) return false;
    notifiedIds.add(id);
    if (notifiedIds.size > 256) {
      const oldest = notifiedIds.values().next().value;
      if (oldest) notifiedIds.delete(oldest);
    }
    return true;
  }

  function emitEvent(ev) {
    if (typeof onEvent !== 'function' || !ev) return;
    try { onEvent(ev); } catch {}
  }

  function sendPush({ threadId = 'main', turnRef, title }) {
    if (!pushService) return;
    const tid = SAFE_THREAD_ID.test(String(threadId || 'main')) ? String(threadId || 'main') : 'main';
    const pushThread = `jarvis:${tid}`;
    try {
      pushService.watch('', pushThread, title, 'muse');
      pushService.observe({
        method: 'turn/started',
        params: { threadId: pushThread, turn: { id: turnRef, status: 'inProgress' } },
      }, '', title);
      pushService.observe({
        method: 'turn/completed',
        params: { threadId: pushThread, turn: { id: turnRef, status: 'completed' } },
      }, '', title);
    } catch {}
  }

  function getActiveRun(tid = null) {
    const run = (tid && activeRunsByThread[tid])
      || activeRunsByThread[activeThreadId]
      || Object.values(activeRunsByThread)[0]
      || null;
    return run ? { ...run, steps: [...(run.steps || [])], media: [...(run.media || [])] } : null;
  }

  function getInteractions() {
    return pendingInteractions.map((i) => ({ ...i, buttons: i.buttons.map((b) => ({ ...b })) }));
  }

  function writeStreamEvent(streamCtx, payload) {
    if (!streamCtx || streamCtx.closed || streamCtx.res.writableEnded || streamCtx.res.destroyed) return;
    try {
      streamCtx.res.write(`data: ${JSON.stringify(payload)}\n\n`);
    } catch {
      streamCtx.closed = true;
    }
  }

  function finishTurnStream(turnId, finalPayload) {
    const ctx = turnStreams.get(turnId);
    if (!ctx) return false;
    turnStreams.delete(turnId);
    clearInterval(ctx.pingTimer);
    clearTimeout(ctx.handoffTimer);
    if (!ctx.closed && !ctx.res.writableEnded && !ctx.res.destroyed) {
      writeStreamEvent(ctx, finalPayload);
      try { ctx.res.write('data: [DONE]\n\n'); } catch {}
      try { ctx.res.end(); } catch {}
    }
    ctx.closed = true;
    return true;
  }

  function adoptRun(tid, incoming, closedId, covered = []) {
    const old = activeRunsByThread[tid];
    if (old && old.run_id !== closedId && !covered.includes(old.run_id)
        && (!incoming || old.run_id === incoming.turn_id)) return old;
    clearApprovalConfirmTimer(tid);
    const run = mapRunToJarvis(incoming, ++eventSeq, '', [], { confirmDelayMs, speculativeApprovalHints });
    if (!run) {
      delete activeRunsByThread[tid];
      return null;
    }
    activeRunsByThread[tid] = run;
    if (run.approval_hint) scheduleApprovalConfirm(tid, run);
    return run;
  }

  function handleUpstreamEvent(ev) {
    if (!ev || typeof ev !== 'object') return;

    if (ev.type === 'connected') {
      clearApprovalConfirmTimer();
      if (ev.doorbell) doorbellStatus = ev.doorbell;
      if (ev.profile) latestProfile = ev.profile;
      if (ev.usage !== undefined) latestUsageRaw = ev.usage;
      const nextRuns = {};
      if (ev.runs && typeof ev.runs === 'object') {
        for (const [tid, r] of Object.entries(ev.runs)) {
          if (isInternalBridgeThread(tid)) continue;
          const mapped = mapRunToJarvis(r, ++eventSeq, '', [], { confirmDelayMs, speculativeApprovalHints });
          if (mapped) nextRuns[tid] = mapped;
        }
      }
      activeRunsByThread = nextRuns;
      for (const [tid, mapped] of Object.entries(nextRuns)) {
        if (mapped.approval_hint && !mapped.approval_confirmed) {
          scheduleApprovalConfirm(tid, mapped);
        }
      }
      pendingInteractions = Array.isArray(ev.pendingInteractions)
        ? ev.pendingInteractions.filter((it) => !isInternalBridgeThread(it?.thread_id || it?.threadId)).map((it) => mapInteractionToJarvis(it, cloudBrowserUrl)).filter(Boolean)
        : [];
      for (const run of Object.values(nextRuns)) notifyOwnerWait('muse', run, pendingInteractions, pushService, rememberNotified);
      emitEvent({
        type: 'snapshot',
        doorbell: doorbellStatus,
        profile: latestProfile,
        usage: mapUsageToPlatform(latestUsageRaw, doorbellStatus),
        threads: Array.isArray(ev.threads) ? ev.threads.filter((t) => !isInternalBridgeThread(t?.id)).map(mapThreadToJarvis) : undefined,
        runs: activeRunsByThread,
        queues: mapQueuesMapToJarvis(stripInternalBridgeMap(ev.queues)),
        interactions: getInteractions(),
      });
      emitEvent({ type: 'interactions', interactions: getInteractions() });
      return;
    }
    const evTid = ev.threadId || ev.thread_id || ev.run?.thread_id || ev.message?.thread_id || ev.interaction?.thread_id || '';
    if (isInternalBridgeThread(evTid)) return;
    if (Array.isArray(ev.threads)) ev = { ...ev, threads: ev.threads.filter(t => !isInternalBridgeThread(t.id)) };
    if (ev.type === 'turn_stopped' || ev.type === 'turn_expired') {
      const run = adoptRun(evTid, ev.run, ev.message?.turn_id);
      if (turnStreams.has(ev.message?.turn_id)) finishTurnStream(ev.message.turn_id, { type: 'done', aborted: true, thread_id: evTid });
      emitEvent({ type: ev.type, thread_id: evTid, turn_id: ev.message?.turn_id, reason: ev.reason, run });
      return;
    }

    if (ev.type === 'hook_status' && ev.hook) {
      doorbellStatus = ev.hook;
      emitEvent({
        type: 'hook_status',
        hook: doorbellStatus,
        account_label: formatMuseAccountLabel(doorbellStatus),
      });
      return;
    }

    if (ev.type === 'usage_updated') {
      latestUsageRaw = ev.usage || null;
      emitEvent({ type: 'usage', usage: mapUsageToPlatform(latestUsageRaw, doorbellStatus) });
      return;
    }

    if (ev.type === 'profile_updated' && ev.profile) {
      latestProfile = ev.profile;
      emitEvent({ type: 'profile', profile: latestProfile });
      return;
    }

    if (ev.type === 'threads' && Array.isArray(ev.threads)) {
      emitEvent({ type: 'threads', threads: ev.threads.map(mapThreadToJarvis) });
      return;
    }

    if (ev.type === 'queue_updated' && ev.threadId) {
      emitEvent({
        type: 'queue_updated',
        thread_id: String(ev.threadId),
        threadId: String(ev.threadId),
        queue: Array.isArray(ev.queue) ? ev.queue.map(mapQueueItemToJarvis).filter(Boolean) : [],
        draining: Boolean(ev.draining),
      });
      return;
    }

    if ((ev.type === 'user_message' || ev.type === 'message_updated') && ev.message) {
      const mappedMsg = mapMessageToJarvis(ev.message);
      const tid = mappedMsg.thread_id;
      let mappedRun = null;
      if (ev.run) {
        mappedRun = mapRunToJarvis(ev.run, ++eventSeq, '', [], { approvalConfirmed: false, confirmDelayMs, speculativeApprovalHints });
        if (mappedRun) {
          activeRunsByThread[tid] = mappedRun;
          if (!mappedRun.approval_hint) clearApprovalConfirmTimer(tid);
        }
      }
      if (ev.doorbell) doorbellStatus = ev.doorbell;
      emitEvent({
        type: ev.type,
        thread_id: tid,
        message: mappedMsg,
        run: mappedRun,
        doorbell: doorbellStatus,
      });
      return;
    }

    if (ev.type === 'run_updated' && ev.run) {
      const tid = String(ev.run.thread_id || ev.threadId || 'main');
      const prev = activeRunsByThread[tid]?.turn_id === ev.run.turn_id ? activeRunsByThread[tid] : null;
      const seq = ++eventSeq;
      const mapped = mapRunToJarvis(ev.run, seq, prev?.partial_text || '', prev?.media || [], {
        approvalConfirmed: confirmDelayMs === 0 ? undefined : false,
        confirmDelayMs,
        speculativeApprovalHints,
      });
      if (mapped) {
        markApproval(mapped, prev, 'muse');
        const visible = ev.activeRun === undefined;
        if (visible) {
          activeRunsByThread[tid] = mapped;
          clearApprovalConfirmTimer(tid);
        } else adoptRun(tid, ev.activeRun, mapped.turn_id);
        const streamCtx = turnStreams.get(mapped.run_id);
        if (streamCtx) {
          writeStreamEvent(streamCtx, { type: 'status', detail: mapped.step_detail, steps: mapped.steps });
        }
        emitEvent({
          type: 'status', stream: ev.stream,
          run_id: mapped.run_id,
          thread_id: tid,
          detail: mapped.step_detail,
          steps: mapped.steps,
          run: mapped,
          ...(!visible ? { activeRun: activeRunsByThread[tid] || null } : {}),
          seq,
        });
        if (visible && mapped.approval_hint) {
          scheduleApprovalConfirm(tid, mapped);
        }
        if (visible) notifyOwnerWait('muse', mapped, pendingInteractions, pushService, rememberNotified);
      }
      return;
    }

    if (ev.type === 'assistant_message' && ev.message) {
      const msg = ev.message;
      const mappedMsg = mapMessageToJarvis(msg);
      const tid = mappedMsg.thread_id;
      const turnId = mappedMsg.turn_id;
      const text = mappedMsg.content;
      const media = mappedMsg.media;
      const isProactive = mappedMsg.proactive;
      const isFinal = mappedMsg.final;
      const mappedThreads = Array.isArray(ev.threads) ? ev.threads.map(mapThreadToJarvis) : undefined;

      if (!isFinal) {
        const seq = ++eventSeq;
        const prev = activeRunsByThread[tid]?.turn_id === turnId ? activeRunsByThread[tid] : null;
        const visible = !ev.run || ev.run.turn_id === turnId;
        if (visible) clearApprovalConfirmTimer(tid);
        if (visible) activeRunsByThread[tid] = {
          progress: msg.progress,
          run_id: turnId || prev?.run_id || `run_${seq}`,
          turn_id: turnId || prev?.run_id || `run_${seq}`,
          thread_id: tid,
          thread_url: 'https://muse.ai/',
          status: 'running',
          seq,
          step_detail: '已收到回复草稿',
          approval_hint: false,
          approval_confirmed: false,
          steps: prev?.steps || [],
          partial_text: text,
          media,
          started_at: prev?.started_at || mappedMsg.created_at,
          updated_at: mappedMsg.updated_at,
        };
        const streamCtx = turnStreams.get(turnId);
        if (streamCtx) {
          if (text) writeStreamEvent(streamCtx, { type: 'replace', content: text });
          if (media.length) writeStreamEvent(streamCtx, { type: 'media', items: media });
        }
        emitEvent({
          type: 'reply_chunk', stream: ev.stream,
          run_id: turnId,
          thread_id: tid,
          message: mappedMsg,
          run: activeRunsByThread[tid],
          content: text,
          media,
          seq,
        });
        return;
      }

      const activeRun = adoptRun(tid, ev.run, turnId, msg.covered_turn_ids);

      const streamCtx = turnStreams.get(turnId);
      if (streamCtx) {
        if (text) writeStreamEvent(streamCtx, { type: 'replace', content: text });
        if (media.length) writeStreamEvent(streamCtx, { type: 'media', items: media });
        finishTurnStream(turnId, {
          type: 'done',
          thread_id: tid,
          thread_url: 'https://muse.ai/',
          message: mappedMsg,
        });
      }

      emitEvent({
        type: 'done', stream: ev.stream, run: activeRun,
        run_id: turnId,
        thread_id: tid,
        thread_url: 'https://muse.ai/',
        message: mappedMsg,
        proactive: isProactive,
        ...(mappedThreads ? { threads: mappedThreads } : {}),
      });

      if (isProactive && typeof proactiveCallback === 'function') {
        try {
          proactiveCallback({
            thread_id: tid,
            message: mappedMsg,
          });
        } catch {}
      }

      if (rememberNotified(`reply:${msg.id}`)) {
        const snippet = String(msg.content || '').replace(/\s+/g, ' ').trim().slice(0, 60);
        const srcTag = String(msg.source_label || '').trim();
        const prefix = isProactive
          ? `${label} · ${srcTag ? `主动提醒(${srcTag})` : '主动提醒'}`
          : label;
        sendPush({
          threadId: tid,
          turnRef: isProactive ? `proactive:${msg.id}` : `reply:${msg.id}`,
          title: `${prefix} · ${snippet || '收到新回复'}`,
        });
      }
      return;
    }

    if (ev.type === 'interaction_created' && ev.interaction) {
      const mapped = mapInteractionToJarvis(ev.interaction, cloudBrowserUrl);
      if (mapped) {
        clearApprovalConfirmTimer(mapped.thread_id);
        pendingInteractions = [
          ...pendingInteractions.filter((i) => i.id !== mapped.id),
          mapped,
        ];
        if (ev.run) {
          const mappedRun = mapRunToJarvis(ev.run, ++eventSeq);
          if (mappedRun) activeRunsByThread[mapped.thread_id] = mappedRun;
        }
        const all = getInteractions();
        for (const ctx of turnStreams.values()) {
          writeStreamEvent(ctx, { type: 'interactions', interactions: all });
        }
        emitEvent({ type: 'interactions', interactions: all, thread_id: mapped.thread_id, run: activeRunsByThread[mapped.thread_id] || null });
        if (rememberNotified(`int:${mapped.id}`)) {
          const actionText = mapped.kind === 'takeover' ? '等待人工接管' : '需要你的确认';
          sendPush({
            threadId: mapped.thread_id,
            turnRef: `interact:${mapped.id}`,
            title: `${label} · ${actionText}：${mapped.title}`,
          });
        }
      }
      return;
    }

    if (ev.type === 'interaction_resolved' && ev.interaction) {
      pendingInteractions = pendingInteractions.filter((i) => i.id !== ev.interaction.id);
      const all = getInteractions();
      for (const ctx of turnStreams.values()) {
        writeStreamEvent(ctx, { type: 'interactions', interactions: all });
      }
      emitEvent({ type: 'interactions', interactions: all, thread_id: String(ev.interaction.thread_id || 'main') });
    }
  }

  async function runRelayLoop(backoffMs = 1500) {
    if (!enabled || stopped) return;
    const ctrl = new AbortController();
    relayAbort = ctrl;
    try {
      const resp = await fetchImpl(`${baseUrl}/v1/muse/events`, {
        method: 'GET',
        headers: { 'X-Muse-Api-Key': apiKey, Accept: 'text/event-stream' },
        signal: ctrl.signal,
      });
      if (!resp.ok || !resp.body) throw new Error(`HTTP ${resp.status}`);
      backoffMs = 1500;
      const reader = resp.body.getReader();
      const dec = new TextDecoder();
      let buf = '';
      while (!stopped) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        let idx;
        while ((idx = buf.indexOf('\n\n')) >= 0) {
          const block = buf.slice(0, idx);
          buf = buf.slice(idx + 2);
          let curEvent = 'muse';
          const dataLines = [];
          for (const line of block.split(/\r?\n/)) {
            if (line.startsWith('event:')) curEvent = line.slice(6).trim();
            else if (line.startsWith('data:')) dataLines.push(line.slice(5).trim());
          }
          if (!dataLines.length) continue;
          try {
            const parsed = JSON.parse(dataLines.join('\n'));
            if (curEvent === 'connected') handleUpstreamEvent({ type: 'connected', ...parsed });
            else handleUpstreamEvent(parsed);
          } catch {}
        }
      }
    } catch {
      // Transient disconnect — reconnect with bounded backoff
    } finally {
      if (relayAbort === ctrl) relayAbort = null;
      if (!stopped) {
        const nextDelay = Math.min(20_000, backoffMs);
        relayTimer = setTimeout(() => {
          relayTimer = null;
          void runRelayLoop(Math.min(20_000, Math.round(nextDelay * 1.6)));
        }, nextDelay);
        relayTimer.unref?.();
      }
    }
  }

  async function upstreamJson(upstreamPath, { method = 'GET', body = undefined, timeoutMs = 20_000 } = {}) {
    if (localMuse) {
      return localMuse.request(upstreamPath, { method, body });
    }
    const opts = {
      method,
      headers: { 'X-Muse-Api-Key': apiKey, Accept: 'application/json' },
      signal: AbortSignal.timeout(timeoutMs),
    };
    if (body !== undefined) {
      opts.headers['Content-Type'] = 'application/json';
      opts.body = JSON.stringify(body);
    }
    const resp = await fetchImpl(`${baseUrl}${upstreamPath}`, opts);
    const data = await resp.json().catch(() => ({ ok: false, error: `HTTP_${resp.status}` }));
    return { status: resp.status, ok: resp.ok, data };
  }

  async function buildJarvisStatePayload(tidOverride = null, limit = 120) {
    const tid = tidOverride || activeThreadId || 'main';
    if (tid === 'new') {
      const { ok, data } = await upstreamJson('/v1/muse/status');
      if (ok && data?.doorbell) doorbellStatus = data.doorbell;
      if (ok && data?.usage !== undefined) latestUsageRaw = data.usage;
      return {
        ok: true,
        account_ok: ok,
        account_label: formatMuseAccountLabel(doorbellStatus),
        active_thread_id: 'new',
        active_thread_url: 'https://muse.ai/thread/new',
        threads: Array.isArray(data?.threads) ? data.threads.map(mapThreadToJarvis) : [{ id: 'main', title: '主对话', is_main: true }],
        messages: [],
        next_before: null,
        active_run: null,
        pending_interactions: getInteractions(),
        doorbell: doorbellStatus,
        usage: mapUsageToPlatform(latestUsageRaw, doorbellStatus),
      };
    }

    const { ok, status, data } = await upstreamJson(`/v1/muse/state?thread_id=${encodeURIComponent(tid)}&limit=${Math.max(1, Math.min(300, Number(limit) || 120))}`);
    if (!ok) {
      return {
        ok: false,
        status,
        account_ok: false,
        account_label: 'Muse MCP 未连接',
        active_thread_id: tid,
        active_thread_url: 'https://muse.ai/',
        threads: [{ id: 'main', title: '主对话', is_main: true }],
        messages: [],
        next_before: null,
        active_run: null,
        pending_interactions: [],
        usage: mapUsageToPlatform(latestUsageRaw, doorbellStatus),
        error: data?.error || `HTTP_${status}`,
      };
    }
    if (data.doorbell) doorbellStatus = data.doorbell;
    if (data.profile) latestProfile = data.profile;
    if (data.usage !== undefined) latestUsageRaw = data.usage;
    const prevRun = activeRunsByThread[tid]?.turn_id === data.activeRun?.turn_id ? activeRunsByThread[tid] : null;
    const mappedRun = data.activeRun
      ? mapRunToJarvis(
          data.activeRun,
          eventSeq,
          prevRun?.partial_text || '',
          prevRun?.media || [],
          {
            approvalConfirmed: prevRun && prevRun.approval_episode === data.activeRun.approval_episode && prevRun.approval_confirmed === true ? true : undefined,
            confirmDelayMs,
            speculativeApprovalHints,
          },
        )
      : null;
    if (mappedRun) activeRunsByThread[tid] = mappedRun;
    else delete activeRunsByThread[tid];

    const mappedInteractions = Array.isArray(data.interactions)
      ? data.interactions.filter((i) => i.status === 'pending').map((it) => mapInteractionToJarvis(it, cloudBrowserUrl)).filter(Boolean)
      : [];
    // Keep interactions across threads without clobbering other threads
    pendingInteractions = [
      ...pendingInteractions.filter((i) => i.thread_id !== tid),
      ...mappedInteractions,
    ];

    return {
      ok: true,
      account_ok: true,
      account_label: formatMuseAccountLabel(doorbellStatus),
      active_thread_id: String(data.thread?.id || tid),
      active_thread_url: 'https://muse.ai/',
      threads: Array.isArray(data.threads) ? data.threads.map(mapThreadToJarvis) : [{ id: 'main', title: '主对话', is_main: true }],
      messages: Array.isArray(data.messages) ? data.messages.map(mapMessageToJarvis) : [],
      next_before: null,
      active_run: mappedRun,
      queue: Array.isArray(data.queue) ? data.queue.map(mapQueueItemToJarvis).filter(Boolean) : [],
      pending_interactions: getInteractions(),
      doorbell: doorbellStatus,
      usage: mapUsageToPlatform(latestUsageRaw, doorbellStatus),
    };
  }

  async function handler(req, res, url) {
    const pathname = url.pathname;
    if (pathname === '/api/muse/config' && req.method === 'GET') {
      if (!requireAuth(req, res)) return true;
      return json(res, 200, {
        enabled,
        embedded: Boolean(localMuse),
        label,
        mode: 'mcp',
        cloudBrowserUrl,
        ...(localMuse?.publicMcpUrl ? { publicMcpUrl: localMuse.publicMcpUrl } : {}),
      });
    }
    if (!enabled) {
      if (!requireAuth(req, res)) return true;
      return json(res, 503, { ok: false, error: 'MUSE_DISABLED' });
    }
    if (!requireAuth(req, res)) return true;
    if (req.method !== 'GET' && req.method !== 'HEAD' && !requireOrigin(req, res)) return true;

    if (pathname === '/api/muse/status' && req.method === 'GET') {
      const { ok, status, data } = await upstreamJson('/v1/muse/status').catch(() => ({ ok: false, status: 502, data: null }));
      if (!ok || !data) return json(res, status || 502, { ok: false, error: 'MUSE_MCP_UNREACHABLE' });
      if (data.doorbell) doorbellStatus = data.doorbell;
      if (data.usage !== undefined) latestUsageRaw = data.usage;
      return json(res, 200, {
        ok: true,
        profile: data.profile || latestProfile,
        doorbell: doorbellStatus,
        usage: mapUsageToPlatform(latestUsageRaw, doorbellStatus),
        threads: Array.isArray(data.threads) ? data.threads.map(mapThreadToJarvis) : [],
        queues: mapQueuesMapToJarvis(data.queues),
        pending_interactions: Array.isArray(data.pendingInteractions)
          ? data.pendingInteractions.map((it) => mapInteractionToJarvis(it, cloudBrowserUrl)).filter(Boolean)
          : [],
      });
    }

    if (pathname === '/api/muse/quota' && req.method === 'GET') {
      const { ok, data } = await upstreamJson('/v1/muse/usage').catch(() => ({ ok: false, data: null }));
      if (ok && data?.doorbell) doorbellStatus = data.doorbell;
      if (ok && data?.usage !== undefined) latestUsageRaw = data.usage;
      return json(res, 200, {
        ok,
        mode: 'mcp',
        doorbell: doorbellStatus,
        usage: mapUsageToPlatform(latestUsageRaw, doorbellStatus),
      });
    }

    if (pathname === '/api/muse/state' && req.method === 'GET') {
      const reqTid = url.searchParams.get('thread_id');
      const tid = reqTid && (reqTid === 'new' || SAFE_THREAD_ID.test(reqTid)) ? reqTid : activeThreadId;
      const limit = Number(url.searchParams.get('limit')) || 120;
      const payload = await buildJarvisStatePayload(tid, limit);
      return json(res, payload.ok ? 200 : (payload.status || 502), payload);
    }

    if (pathname === '/api/muse/read' && req.method === 'POST') {
      const body = await readJson(req);
      const tid = SAFE_THREAD_ID.test(String(body.thread_id || '')) ? String(body.thread_id) : 'main';
      const resp = await upstreamJson('/v1/muse/read', { method: 'POST', body: { thread_id: tid }, timeoutMs: 10_000 });
      return json(res, resp.ok ? 200 : 502, {
        ok: resp.ok,
        threads: Array.isArray(resp.data?.threads) ? resp.data.threads.map(mapThreadToJarvis) : undefined,
      });
    }

    if (pathname === '/api/muse/threads' && req.method === 'POST') {
      const body = await readJson(req);
      const created = await upstreamJson('/v1/muse/threads', {
        method: 'POST',
        body: { title: String(body.title || '').trim() || '新话题' },
      });
      if (!created.ok || !created.data?.thread) {
        return json(res, 502, { ok: false, error: created.data?.error || 'CREATE_THREAD_FAILED' });
      }
      return json(res, 200, {
        ok: true,
        thread: mapThreadToJarvis(created.data.thread),
        threads: Array.isArray(created.data.threads) ? created.data.threads.map(mapThreadToJarvis) : [],
      });
    }

    if (pathname === '/api/muse/thread/new' && req.method === 'POST') {
      activeThreadId = 'new';
      const payload = await buildJarvisStatePayload('new');
      return json(res, 200, payload);
    }

    if (pathname === '/api/muse/thread/select' && req.method === 'POST') {
      const body = await readJson(req);
      const requested = String(body.thread_id || '').trim();
      const tid = (requested === 'new' || SAFE_THREAD_ID.test(requested)) ? requested : 'main';
      activeThreadId = tid;
      const payload = await buildJarvisStatePayload(tid);
      return json(res, payload.ok ? 200 : 502, payload);
    }

    if (pathname === '/api/muse/thread/sync' && req.method === 'POST') {
      const reqTid = url.searchParams.get('thread_id');
      const tid = reqTid && SAFE_THREAD_ID.test(reqTid) ? reqTid : (activeThreadId === 'new' ? 'main' : activeThreadId);
      const payload = await buildJarvisStatePayload(tid);
      return json(res, payload.ok ? 200 : 502, payload);
    }

    const threadMatch = /^\/api\/muse\/thread\/([A-Za-z0-9_-]{1,80})$/.exec(pathname);
    if (threadMatch && req.method === 'PATCH') {
      const tid = threadMatch[1];
      const body = await readJson(req);
      const resp = await upstreamJson(`/v1/muse/threads/${encodeURIComponent(tid)}`, {
        method: 'PATCH',
        body: { title: String(body.title || '').trim() },
      });
      if (!resp.ok) return json(res, resp.status || 502, { ok: false, error: resp.data?.error || 'RENAME_FAILED' });
      return json(res, 200, {
        ok: true,
        thread: resp.data?.thread ? mapThreadToJarvis(resp.data.thread) : null,
        threads: Array.isArray(resp.data?.threads) ? resp.data.threads.map(mapThreadToJarvis) : [],
      });
    }

    if (threadMatch && req.method === 'DELETE') {
      const tid = threadMatch[1];
      if (tid !== 'main') {
        await upstreamJson(`/v1/muse/threads/${encodeURIComponent(tid)}`, { method: 'DELETE' });
      }
      if (activeThreadId === tid) activeThreadId = 'main';
      const payload = await buildJarvisStatePayload('main');
      return json(res, 200, { ...payload, cloud_deleted: true });
    }

    if (pathname === '/api/muse/upload' && req.method === 'POST') {
      let payload;
      try {
        payload = await readCompanionUploadPayload(req, readJson);
      } catch (err) {
        if (err?.status === 413) {
          return json(res, 413, { ok: false, error: 'FILE_TOO_LARGE', max_bytes: MAX_COMPANION_UPLOAD_BYTES });
        }
        throw err;
      }
      const uploadBody = !localMuse && payload.mode === 'binary'
        ? {
            name: payload.body.name,
            mime: payload.body.mime,
            data_base64: payload.body.buffer.toString('base64'),
          }
        : payload.body;
      const up = await upstreamJson('/v1/muse/upload', { method: 'POST', body: uploadBody, timeoutMs: 30_000 });
      if (!up.ok || !up.data?.attachment) {
        return json(res, up.status || 502, {
          ok: false,
          error: up.data?.error || 'UPLOAD_FAILED',
          ...(up.data?.max_bytes ? { max_bytes: up.data.max_bytes } : {}),
        });
      }
      const a = up.data.attachment;
      const mime = String(a.mime || 'application/octet-stream').toLowerCase();
      return json(res, 200, {
        ok: true,
        attachment: {
          ...a,
          is_image: mime.startsWith('image/'),
          url: `/api/muse/media/${encodeURIComponent(String(a.stored_name))}`,
        },
      });
    }

    if (pathname === '/api/muse/queue') {
      if (req.method === 'GET') {
        const tid = SAFE_THREAD_ID.test(String(url.searchParams.get('thread_id') || ''))
          ? String(url.searchParams.get('thread_id'))
          : 'main';
        const qRes = await upstreamJson(`/v1/muse/queue?thread_id=${encodeURIComponent(tid)}`);
        if (!qRes.ok) return json(res, qRes.status || 502, qRes.data || { ok: false, error: 'QUEUE_FAILED' });
        return json(res, 200, {
          ok: true,
          thread_id: tid,
          queue: Array.isArray(qRes.data?.queue) ? qRes.data.queue.map(mapQueueItemToJarvis).filter(Boolean) : [],
        });
      }
      if (req.method === 'POST') {
        const body = await readJson(req);
        const qRes = await upstreamJson('/v1/muse/queue', { method: 'POST', body, timeoutMs: 25_000 });
        if (!qRes.ok) return json(res, qRes.status || 502, qRes.data || { ok: false, error: 'QUEUE_FAILED' });
        const mappedQueue = Array.isArray(qRes.data?.queue) ? qRes.data.queue.map(mapQueueItemToJarvis).filter(Boolean) : [];
        if (qRes.data?.dispatched) {
          const mappedMsg = qRes.data.message ? mapMessageToJarvis(qRes.data.message) : null;
          const mappedRun = qRes.data.run ? mapRunToJarvis(qRes.data.run, ++eventSeq) : null;
          const tid = mappedMsg?.thread_id || String(body?.thread_id || 'main');
          if (mappedRun) activeRunsByThread[tid] = mappedRun;
          return json(res, 200, {
            ok: true,
            dispatched: true,
            steered: Boolean(qRes.data.steered),
            thread_id: tid,
            message: mappedMsg,
            run: mappedRun,
            queue: mappedQueue,
            ring: qRes.data.ring || null,
          });
        }
        return json(res, 200, {
          ok: true,
          item: qRes.data?.item ? mapQueueItemToJarvis(qRes.data.item) : null,
          queue: mappedQueue,
        });
      }
      if (req.method === 'DELETE') {
        const tid = SAFE_THREAD_ID.test(String(url.searchParams.get('thread_id') || ''))
          ? String(url.searchParams.get('thread_id'))
          : 'main';
        const id = String(url.searchParams.get('id') || '').trim();
        const qs = `thread_id=${encodeURIComponent(tid)}${id ? `&id=${encodeURIComponent(id)}` : ''}`;
        const qRes = await upstreamJson(`/v1/muse/queue?${qs}`, { method: 'DELETE' });
        if (!qRes.ok) return json(res, qRes.status || 502, qRes.data || { ok: false, error: 'QUEUE_FAILED' });
        return json(res, 200, {
          ok: true,
          removed: Array.isArray(qRes.data?.removed) ? qRes.data.removed.map(mapQueueItemToJarvis).filter(Boolean) : [],
          queue: Array.isArray(qRes.data?.queue) ? qRes.data.queue.map(mapQueueItemToJarvis).filter(Boolean) : [],
        });
      }
      return json(res, 405, { ok: false, error: 'METHOD_NOT_ALLOWED' });
    }

    if (pathname === '/api/muse/stop' && req.method === 'POST') {
      const body = await readJson(req);
      const threadId = String(body.thread_id || '');
      const turnId = String(body.turn_id || '');
      if (!SAFE_THREAD_ID.test(threadId) || isInternalBridgeThread(threadId) || !turnId) {
        return json(res, 400, { ok: false, error: 'TURN_ID_REQUIRED' });
      }
      const stopped = localMuse?.cancelTurn?.({ threadId, turnId, reason: 'interrupted' }) === true;
      return json(res, stopped ? 200 : 409, { ok: stopped, stopped, thread_id: threadId, turn_id: turnId });
    }
    if (pathname === '/api/muse/send' && req.method === 'POST') {
      const body = await readJson(req, 12 * 1024 * 1024);
      const text = String(body.text || body.message || '').trim();
      const attachments = Array.isArray(body.attachments) ? body.attachments : [];
      if (!text && attachments.length === 0) {
        return json(res, 400, { ok: false, error: '消息不能为空' });
      }
      let targetThread = SAFE_THREAD_ID.test(String(body.thread_id || '')) ? String(body.thread_id) : 'main';
      if (body.new_thread || body.thread_id === 'new') {
        const created = await upstreamJson('/v1/muse/threads', {
          method: 'POST',
          body: { title: text.slice(0, 36) || '新话题' },
        });
        if (!created.ok || !created.data?.thread?.id) {
          return json(res, 502, { ok: false, error: 'CREATE_THREAD_FAILED' });
        }
        targetThread = created.data.thread.id;
      }
      const sendRes = await upstreamJson('/v1/muse/send', {
        method: 'POST',
        body: { thread_id: targetThread, text, attachments, reply_to: body.reply_to || null },
        timeoutMs: 25_000,
      });
      if (!sendRes.ok || !sendRes.data?.message) {
        return json(res, sendRes.status || 502, { ok: false, error: sendRes.data?.error || 'MUSE_SEND_FAILED' });
      }
      const mappedMsg = mapMessageToJarvis(sendRes.data.message);
      const mappedRun = sendRes.data.run ? mapRunToJarvis(sendRes.data.run, ++eventSeq) : null;
      if (mappedRun) activeRunsByThread[targetThread] = mappedRun;
      return json(res, 200, {
        ok: true,
        thread_id: targetThread,
        message: mappedMsg,
        run: mappedRun,
        ring: sendRes.data.ring || null,
      });
    }

    if (pathname === '/api/muse/resend' && req.method === 'POST') {
      const body = await readJson(req);
      const resp = await upstreamJson('/v1/muse/resend', {
        method: 'POST',
        body: { message_id: String(body.message_id || '') },
        timeoutMs: 20_000,
      });
      if (!resp.ok || !resp.data?.message) {
        return json(res, resp.status || 502, { ok: false, error: resp.data?.error || 'RESEND_FAILED' });
      }
      const mappedMsg = mapMessageToJarvis(resp.data.message);
      const mappedRun = resp.data.run ? mapRunToJarvis(resp.data.run, ++eventSeq) : null;
      if (mappedRun) activeRunsByThread[mappedMsg.thread_id] = mappedRun;
      return json(res, 200, { ok: true, message: mappedMsg, run: mappedRun, ring: resp.data.ring || null });
    }

    if (pathname === '/api/muse/interact' && req.method === 'POST') {
      const body = await readJson(req);
      const interactionId = String(body.interaction_id || '').trim();
      const actionLabel = String(body.action_label || body.label || '').trim();
      const actionId = String(body.action_id || '').trim();
      const note = String(body.note || '').trim();
      const reqTid = SAFE_THREAD_ID.test(String(body.thread_id || '')) ? String(body.thread_id) : activeThreadId;
      const resp = await upstreamJson('/v1/muse/interact', {
        method: 'POST',
        body: { interaction_id: interactionId, action_id: actionId, label: actionLabel, note,
          ...(body.thread_id ? { thread_id: body.thread_id } : {}) },
      });
      if (!resp.ok || resp.data?.ok === false) {
        return json(res, resp.status >= 400 ? resp.status : 502, {
          ok: false, clicked: false, error: resp.data?.error || 'INTERACTION_NOT_ACCEPTED',
        });
      }
      const payload = await buildJarvisStatePayload(reqTid);
      return json(res, 200, { ...payload, clicked: resp.ok, interaction: resp.data?.interaction || null });
    }

    const mediaMatch = /^\/api\/muse\/media\/([A-Za-z0-9._-]{1,160})$/.exec(pathname);
    if (mediaMatch && req.method === 'GET') {
      const fname = mediaMatch[1];
      if (!SAFE_MEDIA_NAME.test(fname)) return json(res, 400, { ok: false, error: 'BAD_MEDIA_NAME' });
      if (localMuse) {
        const media = await localMuse.readMedia(fname);
        if (!media.ok) return json(res, media.status || 404, { ok: false, error: media.error || 'MEDIA_NOT_FOUND' });
        res.writeHead(200, {
          ...(typeof secureHeaders === 'function' ? secureHeaders() : {}),
          'Content-Type': media.contentType,
          'Cache-Control': 'private, max-age=3600',
        });
        res.end(media.buffer);
        return true;
      }
      try {
        const resp = await fetchImpl(`${baseUrl}/v1/muse/media/${encodeURIComponent(fname)}`, {
          headers: { 'X-Muse-Api-Key': apiKey },
          signal: AbortSignal.timeout(15_000),
        });
        if (!resp.ok) return json(res, resp.status, { ok: false, error: 'MEDIA_NOT_FOUND' });
        const buf = Buffer.from(await resp.arrayBuffer());
        res.writeHead(200, {
          ...(typeof secureHeaders === 'function' ? secureHeaders() : {}),
          'Content-Type': resp.headers.get('content-type') || 'application/octet-stream',
          'Cache-Control': 'private, max-age=3600',
        });
        res.end(buf);
        return true;
      } catch {
        return json(res, 502, { ok: false, error: 'MUSE_MCP_UNREACHABLE' });
      }
    }

    // Legacy streaming endpoint preserved for backwards compatibility
    if (pathname === '/api/muse/chat/stream' && req.method === 'POST') {
      const body = await readJson(req, 12 * 1024 * 1024);
      const text = String(body.message || body.text || '').trim();
      const rawImages = Array.isArray(body.images) ? body.images : [];
      const rawFiles = Array.isArray(body.files) ? body.files : [];
      if (!text && rawImages.length === 0 && rawFiles.length === 0) {
        return json(res, 400, { ok: false, error: '消息不能为空' });
      }

      let targetThread = SAFE_THREAD_ID.test(String(body.thread_id || '')) ? String(body.thread_id) : (activeThreadId === 'new' ? 'main' : activeThreadId);
      if (body.new_thread || activeThreadId === 'new') {
        const created = await upstreamJson('/v1/muse/threads', {
          method: 'POST',
          body: { title: text.slice(0, 36) || '新对话' },
        });
        if (!created.ok || !created.data?.thread?.id) {
          return json(res, 502, { ok: false, error: 'CREATE_THREAD_FAILED' });
        }
        targetThread = created.data.thread.id;
      }
      activeThreadId = targetThread;

      const attachments = [];
      const itemsToUpload = rawFiles.length
        ? rawFiles.map((f, i) => parseDataUrl(f?.dataUrl, i, f?.name))
        : rawImages.map((img, i) => parseDataUrl(img, i));
      for (const parsed of itemsToUpload.filter(Boolean).slice(0, 8)) {
        const up = await upstreamJson('/v1/muse/upload', { method: 'POST', body: parsed, timeoutMs: 25_000 });
        if (up.ok && up.data?.attachment) {
          attachments.push(up.data.attachment);
        }
      }

      const sendRes = await upstreamJson('/v1/muse/send', {
        method: 'POST',
        body: { thread_id: targetThread, text, attachments },
        timeoutMs: 20_000,
      });
      if (!sendRes.ok || !sendRes.data?.message?.turn_id) {
        return json(res, 502, { ok: false, error: sendRes.data?.error || 'MUSE_SEND_FAILED' });
      }

      const turnId = String(sendRes.data.message.turn_id);
      const initialRun = mapRunToJarvis(sendRes.data.run || {
        turn_id: turnId,
        thread_id: targetThread,
        phase: '已触发门铃，等待 Muse Hook 唤醒…',
        started_at: new Date().toISOString(),
      }, ++eventSeq);
      activeRunsByThread[targetThread] = initialRun;

      emitEvent({ type: 'started', run: initialRun, refreshMessages: true });

      res.writeHead(200, {
        ...(typeof secureHeaders === 'function' ? secureHeaders() : {}),
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
      });

      const streamCtx = { res, turnId, threadId: targetThread, closed: false, pingTimer: null, handoffTimer: null };
      turnStreams.set(turnId, streamCtx);

      writeStreamEvent(streamCtx, { type: 'thread', thread_id: targetThread, thread_url: 'https://muse.ai/' });
      writeStreamEvent(streamCtx, { type: 'status', detail: initialRun.step_detail, steps: initialRun.steps });

      streamCtx.pingTimer = setInterval(() => {
        if (streamCtx.closed || res.writableEnded || res.destroyed) return;
        try { res.write(': ping\n\n'); } catch {}
      }, 20_000);
      streamCtx.pingTimer.unref?.();

      streamCtx.handoffTimer = setTimeout(() => {
        const curRun = activeRunsByThread[targetThread] || initialRun;
        finishTurnStream(turnId, {
          type: 'done',
          thread_id: targetThread,
          thread_url: 'https://muse.ai/',
          handoff_to_background: true,
          active_run: curRun,
        });
      }, 240_000);
      streamCtx.handoffTimer.unref?.();

      req.on('close', () => {
        if (!turnStreams.has(turnId)) return;
        turnStreams.delete(turnId);
        clearInterval(streamCtx.pingTimer);
        clearTimeout(streamCtx.handoffTimer);
        streamCtx.closed = true;
      });
      return true;
    }

    return json(res, 404, { ok: false, error: 'NOT_FOUND' });
  }

  handler.enabled = enabled;
  handler.getActiveRun = getActiveRun;
  handler.getInteractions = getInteractions;
  handler.getPlatformUsage = async () => {
    if (!enabled) return null;
    try {
      const { ok, data } = await upstreamJson('/v1/muse/usage', { timeoutMs: 5_000 });
      if (ok && data) {
        if (data.doorbell) doorbellStatus = data.doorbell;
        if (data.usage !== undefined) latestUsageRaw = data.usage;
        return mapUsageToPlatform(latestUsageRaw, doorbellStatus);
      }
    } catch {}
    return latestUsageRaw ? mapUsageToPlatform(latestUsageRaw, doorbellStatus) : null;
  };
  handler.recoverPendingRun = async () => {};
  handler.startProactiveMonitor = ({ onProactive } = {}) => {
    proactiveCallback = typeof onProactive === 'function' ? onProactive : null;
    if (!enabled) return;
    if (localMuse) {
      if (localUnsub) return;
      stopped = false;
      localUnsub = localMuse.subscribe(handleUpstreamEvent);
      return;
    }
    if (relayAbort || relayTimer) return;
    stopped = false;
    void runRelayLoop();
  };
  handler.stopProactiveMonitor = () => {
    stopped = true;
    clearApprovalConfirmTimer();
    if (localUnsub) { try { localUnsub(); } catch {} localUnsub = null; }
    if (relayTimer) { clearTimeout(relayTimer); relayTimer = null; }
    if (relayAbort) { try { relayAbort.abort(); } catch {} relayAbort = null; }
    for (const [turnId] of Array.from(turnStreams.entries())) {
      finishTurnStream(turnId, { type: 'done', aborted: true, thread_id: activeThreadId });
    }
  };
  handler.runMaintenance = async ({ dryRun = false } = {}) => {
    if (!enabled) return null;
    try {
      const qs = dryRun ? '?dry_run=1' : '';
      const { ok, data } = await upstreamJson(`/v1/muse/maintenance${qs}`, { method: 'POST', timeoutMs: 15_000 });
      if (!ok || !data) return null;
      return {
        ok: data.ok !== false,
        file_errors: Number(data.file_errors || 0),
        stale_tmp_removed: Number(data.staleTmpRemoved || data.stale_tmp_removed || 0),
        media_removed: Number(data.mediaRemoved || 0),
        bytes_saved: Number(data.bytesSaved || data.bytes_saved || 0),
        expired_interactions: Number(data.expiredInteractions || data.expired_interactions || 0),
        stale_runs_cleared: Number(data.staleRunsCleared || data.stale_runs_cleared || 0),
      };
    } catch {
      return null;
    }
  };
  handler._handleUpstreamEvent = handleUpstreamEvent;

  return handler;
}
