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
// Opt-in HTTP/SSE/media/push proxy for an external codex-web-dots MCP Events bridge.
// Disabled cleanly when config.dotsBaseUrl or config.dotsApiKey is unset.

import {
  MAX_COMPANION_UPLOAD_BYTES,
  NATIVE_APPROVAL_CONFIRM_MS,
  isNativeApprovalHintConfirmed,
  isNativeApprovalHintText,
  readCompanionUploadPayload,
} from './companions/constants.mjs';

const SAFE_THREAD_ID = /^[A-Za-z0-9_-]{1,80}$/;
const SAFE_MEDIA_NAME = /^[A-Za-z0-9._-]{1,160}$/;

function decorateDotsRun(run, {
  approvalConfirmed = undefined,
  confirmDelayMs = NATIVE_APPROVAL_CONFIRM_MS,
  speculativeApprovalHints = false,
} = {}) {
  if (!run || typeof run !== 'object') return run;
  const active = ['working', 'thinking', 'dispatched', 'waiting_human'].includes(run.state);
  const hasRealCard = active && Boolean(run.approval_card);
  const approvalHint = hasRealCard
    || (speculativeApprovalHints && active && (Boolean(run.approval_hint) || isNativeApprovalHintText(run.status_text)));
  const resolvedConfirmed = hasRealCard
    ? true
    : (approvalHint
      ? (typeof approvalConfirmed === 'boolean'
        ? approvalConfirmed
        : isNativeApprovalHintConfirmed({ ...run, approval_hint: approvalHint }, Date.now(), confirmDelayMs))
      : false);
  return { ...run, approval_hint: approvalHint, approval_confirmed: resolvedConfirmed };
}

function decorateDotsRunsMap(runs, opts = {}) {
  const out = {};
  if (!runs || typeof runs !== 'object') return out;
  for (const [tid, run] of Object.entries(runs)) {
    if (run && typeof run === 'object') out[tid] = decorateDotsRun(run, opts);
  }
  return out;
}

export function createDotsBridgeHandler({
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
  const localDots = companionsHub?.dots?.enabled ? companionsHub.dots : null;
  const baseUrl = String(config.dotsBaseUrl || '').trim().replace(/\/+$/, '');
  const apiKey = String(config.dotsApiKey || '').trim();
  const label = String(config.dotsLabel || 'Dots').trim() || 'Dots';
  const cloudBrowserUrl = String(config.cloudBrowserUrl || '').trim();
  const enabled = Boolean(localDots || (baseUrl && apiKey));

  let latestSnapshot = {
    profile: { name: label, subtitle: 'OpenAI 云端智能体', handle: '', statusNote: '' },
    subscriptions: { activeCount: 0, events: [], items: [] },
    threads: [],
    runs: {},
    queues: {},
    pendingInteractions: [],
  };
  const notifiedIds = new Set();
  const approvalConfirmTimers = new Map();
  const confirmDelayMs = Math.max(0, Number(approvalConfirmDelayMs) || 0);
  let relayAbort = null;
  let relayTimer = null;
  let localUnsub = null;
  let stopped = false;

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

  function scheduleApprovalConfirm(tid, decoratedRun) {
    clearApprovalConfirmTimer(tid);
    if (!decoratedRun?.approval_hint) return;
    const stamp = decoratedRun.updated_at || decoratedRun.started_at || '';
    const expectedTurnId = decoratedRun.turn_id;
    const confirmNow = () => {
      approvalConfirmTimers.delete(tid);
      if (stopped) return;
      const cur = latestSnapshot.runs?.[tid];
      if (!cur || !['working', 'thinking', 'dispatched', 'waiting_human'].includes(cur.state) || !cur.approval_hint) return;
      if (cur.turn_id !== expectedTurnId || (cur.updated_at || cur.started_at || '') !== stamp) return;
      const confirmedRun = { ...cur, approval_confirmed: true };
      latestSnapshot.runs = { ...(latestSnapshot.runs || {}), [tid]: confirmedRun };
      emitEvent({ type: 'status', threadId: tid, run: confirmedRun });
      if (companionsHub?.unattendedReview?.() && companionsHub.reviewHistory?.handledHint('dots', confirmedRun)) return;
      const approvalKey = approvalTurn('dots', confirmedRun);
      if (rememberNotified(approvalKey.slice(0, approvalKey.lastIndexOf(':')))) {
        const baseName = latestSnapshot.profile?.name || label;
        const lastStep = Array.isArray(confirmedRun.steps) ? String(confirmedRun.steps.at(-1)?.text || '') : '';
        const extra = lastStep && lastStep !== confirmedRun.status_text ? `（${lastStep.slice(0, 30)}）` : '';
        sendPushNotification({
          threadId: tid,
          turnRef: approvalKey,
          title: `${baseName} · 可能需要授权，请查看 OWeb 会话${extra}`,
        });
      }
    };
    if (confirmDelayMs === 0 || decoratedRun.approval_confirmed) {
      confirmNow();
      return;
    }
    const timer = setTimeout(confirmNow, approvalDelay(decoratedRun, confirmDelayMs));
    timer.unref?.();
    approvalConfirmTimers.set(tid, timer);
  }

  function emitEvent(ev) {
    if (typeof onEvent !== 'function' || !ev) return;
    try { onEvent(ev); } catch {}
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

  function sendPushNotification({ threadId, turnRef, title }) {
    if (!pushService) return;
    const tid = SAFE_THREAD_ID.test(String(threadId || 'main')) ? String(threadId || 'main') : 'main';
    const pushThread = `dots:${tid}`;
    try {
      pushService.watch('', pushThread, title, 'dots');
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

  // Never clear another turn's approval timer on a late reply. Restore a
  // promoted turn immediately, including its quiet interval, without reload.
  function adoptRun(tid, incoming, closedId, covered = []) {
    const old = latestSnapshot.runs[tid];
    if (old && old.turn_id !== closedId && !covered.includes(old.turn_id)
        && (!incoming || incoming.turn_id === old.turn_id)) return old;
    clearApprovalConfirmTimer(tid);
    if (!incoming) {
      delete latestSnapshot.runs[tid];
      return null;
    }
    const next = decorateDotsRun(incoming, { confirmDelayMs, speculativeApprovalHints });
    latestSnapshot.runs[tid] = next;
    notifyOwnerWait('dots', next, latestSnapshot.pendingInteractions, pushService, rememberNotified);
    if (next.approval_hint) scheduleApprovalConfirm(tid, next);
    return next;
  }

  function handleUpstreamEvent(ev) {
    if (!ev || typeof ev !== 'object') return;
    if (ev.type === 'connected') {
      clearApprovalConfirmTimer();
      const runs = decorateDotsRunsMap(stripInternalBridgeMap(ev.runs), { confirmDelayMs, speculativeApprovalHints });
      latestSnapshot = {
        profile: ev.profile || latestSnapshot.profile,
        subscriptions: ev.subscriptions || latestSnapshot.subscriptions,
        threads: Array.isArray(ev.threads) ? ev.threads.filter((t) => !isInternalBridgeThread(t?.id)) : (latestSnapshot.threads || []),
        runs,
        queues: stripInternalBridgeMap(ev.queues),
        pendingInteractions: Array.isArray(ev.pendingInteractions) ? ev.pendingInteractions.filter((it) => !isInternalBridgeThread(it?.thread_id || it?.threadId)) : [],
      };
      for (const [tid, run] of Object.entries(runs)) {
        notifyOwnerWait('dots', run, latestSnapshot.pendingInteractions, pushService, rememberNotified);
        if (run.approval_hint && !run.approval_confirmed) {
          scheduleApprovalConfirm(tid, run);
        }
      }
      emitEvent({ type: 'snapshot', snapshot: latestSnapshot });
      return;
    }
    const evTid = ev.threadId || ev.thread_id || ev.run?.thread_id || ev.message?.thread_id || ev.interaction?.thread_id || '';
    if (isInternalBridgeThread(evTid)) return;
    if (Array.isArray(ev.threads)) ev = { ...ev, threads: ev.threads.filter(t => !isInternalBridgeThread(t.id)) };
    if (ev.type === 'turn_stopped' || ev.type === 'turn_expired') {
      const run = adoptRun(evTid, ev.run, ev.message?.turn_id);
      latestSnapshot.pendingInteractions = latestSnapshot.pendingInteractions.filter(i =>
        i.thread_id !== evTid || i.turn_id !== ev.message?.turn_id);
      emitEvent({ type: ev.type, thread_id: evTid, turn_id: ev.message?.turn_id, reason: ev.reason, run });
      return;
    }
    let outboundEv = ev;
    if (ev.type === 'subscription' && ev.subscriptions) {
      latestSnapshot.subscriptions = ev.subscriptions;
    } else if (ev.type === 'profile' && ev.profile) {
      latestSnapshot.profile = ev.profile;
    } else if (ev.type === 'threads' && Array.isArray(ev.threads)) {
      latestSnapshot.threads = ev.threads;
    } else if (ev.type === 'queue_updated' && ev.threadId) {
      const nextQueues = { ...(latestSnapshot.queues || {}) };
      if (Array.isArray(ev.queue) && ev.queue.length) nextQueues[ev.threadId] = ev.queue;
      else delete nextQueues[ev.threadId];
      latestSnapshot.queues = nextQueues;
    } else if (ev.type === 'status' && ev.run) {
      const tid = String(ev.run.thread_id || ev.threadId || 'main');
      if (ev.activeRun && ev.activeRun.turn_id !== ev.run.turn_id) {
        const activeRun = adoptRun(tid, ev.activeRun, ev.run.turn_id);
        emitEvent({ ...ev, activeRun });
        return;
      }
      clearApprovalConfirmTimer(tid);
      const decoratedRun = decorateDotsRun(ev.run, {
        approvalConfirmed: confirmDelayMs === 0 ? undefined : false,
        confirmDelayMs,
        speculativeApprovalHints,
      });
      markApproval(decoratedRun, latestSnapshot.runs[tid], 'dots');
      outboundEv = { ...ev, run: decoratedRun };
      if (ev.activeRun === null) delete latestSnapshot.runs[tid];
      else latestSnapshot.runs = { ...(latestSnapshot.runs || {}), [tid]: decoratedRun };
      emitEvent(outboundEv);
      if (ev.activeRun !== null) notifyOwnerWait('dots', decoratedRun, latestSnapshot.pendingInteractions, pushService, rememberNotified);
      if (decoratedRun.approval_hint) {
        scheduleApprovalConfirm(tid, decoratedRun);
      }
      return;
    } else if ((ev.type === 'reply_chunk' || (ev.type === 'reply' && !ev.final)) && ev.message) {
      const tid = String(ev.message.thread_id || 'main');
      const prev = latestSnapshot.runs?.[tid];
      if (prev?.turn_id === ev.message.turn_id) {
        clearApprovalConfirmTimer(tid);
        if (prev.approval_hint || ev.run?.turn_id === ev.message.turn_id) {
          const run = { progress: ev.message.progress, thread_id: tid, turn_id: prev.turn_id, state: 'working',
            status_text: '已收到回复草稿', started_at: prev.started_at, updated_at: ev.message.updated_at,
            steps: prev.steps || [], approval_hint: false, approval_confirmed: false };
          latestSnapshot.runs = { ...latestSnapshot.runs, [tid]: run };
          emitEvent({ type: 'status', threadId: tid, run, stream: { kind: 'status', text: run.status_text } });
        }
      }
    } else if ((ev.type === 'user_message' || ev.type === 'message_updated') && ev.message) {
      const tid = String(ev.message.thread_id || 'main');
      if (ev.run) {
        const decoratedRun = decorateDotsRun(ev.run, { approvalConfirmed: false, confirmDelayMs, speculativeApprovalHints });
        const old = latestSnapshot.runs[tid];
        if (!decoratedRun.approval_hint) clearApprovalConfirmTimer(tid);
        const run = old?.turn_id === decoratedRun.turn_id && old.approval_confirmed && decoratedRun.approval_hint
          ? old : decoratedRun;
        latestSnapshot.runs[tid] = run;
        outboundEv = { ...ev, run };
      }
    } else if (ev.type === 'reply' && ev.final && ev.message) {
      const isProactive = Boolean(ev.proactive || ev.message.proactive);
      const run = adoptRun(evTid, ev.run, ev.message.turn_id, ev.message.covered_turn_ids);
      outboundEv = { ...ev, run };
      if (Array.isArray(ev.threads)) latestSnapshot.threads = ev.threads;
      if (rememberNotified(`reply:${ev.message.id}`)) {
        const snippet = String(ev.message.content || '').replace(/\s+/g, ' ').trim().slice(0, 60);
        const sourceTag = String(ev.message.source || '').trim();
        const baseName = latestSnapshot.profile?.name || label;
        const header = isProactive
          ? `${baseName} · ${sourceTag ? `主动提醒(${sourceTag})` : '主动提醒'}`
          : baseName;
        sendPushNotification({
          threadId: ev.message.thread_id,
          turnRef: isProactive ? `proactive:${ev.message.id}` : `reply:${ev.message.id}`,
          title: `${header} · ${snippet || '收到新回复'}`,
        });
      }
    } else if (ev.type === 'interaction' && ev.interaction) {
      if (ev.interaction.turn_id === latestSnapshot.runs[evTid]?.turn_id) clearApprovalConfirmTimer(evTid);
      const others = (latestSnapshot.pendingInteractions || []).filter((i) => i.id !== ev.interaction.id);
      if (ev.interaction.status === 'pending') others.push(ev.interaction);
      latestSnapshot.pendingInteractions = others;
      if (ev.run !== undefined) {
        const runs = { ...(latestSnapshot.runs || {}) };
        if (ev.run) runs[ev.interaction.thread_id] = ev.run;
        else delete runs[ev.interaction.thread_id];
        latestSnapshot.runs = runs;
      }
      if (rememberNotified(`int:${ev.interaction.id}`)) {
        const actionLabel = ev.interaction.kind === 'takeover' ? '等待人工接管' : '需要你的确认';
        sendPushNotification({
          threadId: ev.interaction.thread_id,
          turnRef: `proactive:int:${ev.interaction.id}`,
          title: `${latestSnapshot.profile?.name || label} · ${actionLabel}：${ev.interaction.title}`,
        });
      }
    } else if (ev.type === 'interaction_resolved' && ev.interaction) {
      latestSnapshot.pendingInteractions = (latestSnapshot.pendingInteractions || []).filter((i) => i.id !== ev.interaction.id);
    }
    emitEvent(outboundEv);
  }

  async function runRelayLoop(backoffMs = 1500) {
    if (!enabled || stopped) return;
    const ctrl = new AbortController();
    relayAbort = ctrl;
    try {
      const resp = await fetchImpl(`${baseUrl}/v1/dots/events`, {
        method: 'GET',
        headers: { 'X-Dots-Api-Key': apiKey, Accept: 'text/event-stream' },
        signal: ctrl.signal,
      });
      if (!resp.ok || !resp.body) throw new Error(`HTTP ${resp.status}`);
      backoffMs = 1500;
      const reader = resp.body.getReader();
      const dec = new TextDecoder();
      let buf = '';
      let curEvent = 'dots';
      while (!stopped) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        let idx;
        while ((idx = buf.indexOf('\n\n')) >= 0) {
          const block = buf.slice(0, idx);
          buf = buf.slice(idx + 2);
          let dataLines = [];
          curEvent = 'dots';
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
      // Transient disconnect — reconnect smoothly with capped backoff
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

  async function proxyJson(req, res, upstreamPath, { method = req.method, body = undefined, timeoutMs = 20_000 } = {}) {
    if (localDots) {
      try {
        const result = await localDots.request(upstreamPath, { method, body });
        return json(res, result.status, result.data);
      } catch (err) {
        return json(res, 500, { ok: false, error: 'DOTS_INTERNAL_ERROR', message: err?.message || 'Dots handler failed' });
      }
    }
    try {
      const opts = {
        method,
        headers: { 'X-Dots-Api-Key': apiKey, Accept: 'application/json' },
        signal: AbortSignal.timeout(timeoutMs),
      };
      if (body !== undefined) {
        opts.headers['Content-Type'] = 'application/json';
        opts.body = JSON.stringify(body);
      }
      const resp = await fetchImpl(`${baseUrl}${upstreamPath}`, opts);
      const data = await resp.json().catch(() => ({ ok: false, error: `HTTP_${resp.status}` }));
      return json(res, resp.status, data);
    } catch (err) {
      return json(res, 502, { ok: false, error: 'DOTS_UNREACHABLE', message: err?.message || 'Unable to reach codex-web-dots' });
    }
  }

  async function handler(req, res, url) {
    const pathname = url.pathname;
    if (pathname === '/api/dots/config' && req.method === 'GET') {
      if (!requireAuth(req, res)) return true;
      return json(res, 200, {
        enabled,
        embedded: Boolean(localDots),
        label,
        cloudBrowserUrl,
        ...(localDots?.publicMcpUrl ? { publicMcpUrl: localDots.publicMcpUrl } : {}),
        snapshot: enabled ? latestSnapshot : null,
      });
    }
    if (!enabled) {
      if (!requireAuth(req, res)) return true;
      return json(res, 503, { ok: false, error: 'DOTS_DISABLED' });
    }
    if (!requireAuth(req, res)) return true;
    if (req.method !== 'GET' && req.method !== 'HEAD' && !requireOrigin(req, res)) return true;

    if (pathname === '/api/dots/status' && req.method === 'GET') {
      return proxyJson(req, res, '/v1/dots/status');
    }
    if (pathname === '/api/dots/state' && req.method === 'GET') {
      const tid = SAFE_THREAD_ID.test(String(url.searchParams.get('thread_id') || ''))
        ? String(url.searchParams.get('thread_id'))
        : 'main';
      const limit = Math.max(1, Math.min(300, Number(url.searchParams.get('limit')) || 120));
      return proxyJson(req, res, `/v1/dots/state?thread_id=${encodeURIComponent(tid)}&limit=${limit}`);
    }
    if (pathname === '/api/dots/threads' && req.method === 'GET') {
      return proxyJson(req, res, '/v1/dots/threads');
    }
    if (pathname === '/api/dots/threads' && req.method === 'POST') {
      const body = await readJson(req);
      return proxyJson(req, res, '/v1/dots/threads', { method: 'POST', body });
    }
    const threadMatch = /^\/api\/dots\/threads\/([A-Za-z0-9_-]{1,80})$/.exec(pathname);
    if (threadMatch && (req.method === 'PATCH' || req.method === 'DELETE')) {
      const body = req.method === 'PATCH' ? await readJson(req) : undefined;
      return proxyJson(req, res, `/v1/dots/threads/${encodeURIComponent(threadMatch[1])}`, { method: req.method, body });
    }
    if (pathname === '/api/dots/stop' && req.method === 'POST') {
      const body = await readJson(req);
      const threadId = String(body.thread_id || '');
      const turnId = String(body.turn_id || '');
      if (!SAFE_THREAD_ID.test(threadId) || isInternalBridgeThread(threadId) || !turnId) {
        return json(res, 400, { ok: false, error: 'TURN_ID_REQUIRED' });
      }
      const stopped = localDots?.cancelTurn?.({ threadId, turnId, reason: 'interrupted' }) === true;
      return json(res, stopped ? 200 : 409, { ok: stopped, stopped, thread_id: threadId, turn_id: turnId });
    }
    if (pathname === '/api/dots/send' && req.method === 'POST') {
      const body = await readJson(req);
      return proxyJson(req, res, '/v1/dots/send', { method: 'POST', body, timeoutMs: 30_000 });
    }
    if (pathname === '/api/dots/queue') {
      if (req.method === 'GET') {
        const tid = SAFE_THREAD_ID.test(String(url.searchParams.get('thread_id') || ''))
          ? String(url.searchParams.get('thread_id'))
          : 'main';
        return proxyJson(req, res, `/v1/dots/queue?thread_id=${encodeURIComponent(tid)}`);
      }
      if (req.method === 'POST') {
        const body = await readJson(req);
        return proxyJson(req, res, '/v1/dots/queue', { method: 'POST', body, timeoutMs: 30_000 });
      }
      if (req.method === 'DELETE') {
        const tid = SAFE_THREAD_ID.test(String(url.searchParams.get('thread_id') || ''))
          ? String(url.searchParams.get('thread_id'))
          : 'main';
        const id = String(url.searchParams.get('id') || '').trim();
        const qs = `thread_id=${encodeURIComponent(tid)}${id ? `&id=${encodeURIComponent(id)}` : ''}`;
        return proxyJson(req, res, `/v1/dots/queue?${qs}`, { method: 'DELETE' });
      }
      return json(res, 405, { ok: false, error: 'METHOD_NOT_ALLOWED' });
    }
    if (pathname === '/api/dots/resend' && req.method === 'POST') {
      const body = await readJson(req);
      return proxyJson(req, res, '/v1/dots/resend', { method: 'POST', body, timeoutMs: 30_000 });
    }
    if (pathname === '/api/dots/interact' && req.method === 'POST') {
      const body = await readJson(req);
      return proxyJson(req, res, '/v1/dots/interact', { method: 'POST', body, timeoutMs: 30_000 });
    }
    if (pathname === '/api/dots/read' && req.method === 'POST') {
      const body = await readJson(req);
      return proxyJson(req, res, '/v1/dots/read', { method: 'POST', body, timeoutMs: 10_000 });
    }
    if (pathname === '/api/dots/upload' && req.method === 'POST') {
      let payload;
      try {
        payload = await readCompanionUploadPayload(req, readJson);
      } catch (err) {
        if (err?.status === 413) {
          return json(res, 413, { ok: false, error: 'FILE_TOO_LARGE', max_bytes: MAX_COMPANION_UPLOAD_BYTES });
        }
        throw err;
      }
      const uploadBody = !localDots && payload.mode === 'binary'
        ? {
            name: payload.body.name,
            mime: payload.body.mime,
            data_base64: payload.body.buffer.toString('base64'),
          }
        : payload.body;
      return proxyJson(req, res, '/v1/dots/upload', { method: 'POST', body: uploadBody, timeoutMs: 30_000 });
    }
    const mediaMatch = /^\/api\/dots\/media\/([A-Za-z0-9._-]{1,160})$/.exec(pathname);
    if (mediaMatch && req.method === 'GET') {
      const name = mediaMatch[1];
      if (!SAFE_MEDIA_NAME.test(name)) return json(res, 400, { ok: false, error: 'BAD_MEDIA_NAME' });
      if (localDots) {
        const media = await localDots.readMedia(name);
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
        const resp = await fetchImpl(`${baseUrl}/v1/dots/media/${encodeURIComponent(name)}`, {
          headers: { 'X-Dots-Api-Key': apiKey },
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
        return json(res, 502, { ok: false, error: 'DOTS_UNREACHABLE' });
      }
    }
    return json(res, 404, { ok: false, error: 'NOT_FOUND' });
  }

  handler.enabled = enabled;
  handler.getSnapshot = () => (enabled ? { ...latestSnapshot } : null);
  handler.startEventRelay = () => {
    if (!enabled) return;
    if (localDots) {
      if (localUnsub) return;
      stopped = false;
      localUnsub = localDots.subscribe(handleUpstreamEvent);
      return;
    }
    if (relayAbort || relayTimer) return;
    stopped = false;
    void runRelayLoop();
  };
  handler.stopEventRelay = () => {
    stopped = true;
    clearApprovalConfirmTimer();
    if (localUnsub) { try { localUnsub(); } catch {} localUnsub = null; }
    if (relayTimer) { clearTimeout(relayTimer); relayTimer = null; }
    if (relayAbort) { try { relayAbort.abort(); } catch {} relayAbort = null; }
  };
  handler.runMaintenance = async ({ dryRun = false } = {}) => {
    if (!enabled) return null;
    if (localDots) {
      const qs = dryRun ? '?dry_run=1' : '';
      const res = await localDots.request(`/v1/dots/maintenance${qs}`, { method: 'POST' }).catch(() => null);
      return res?.ok ? res.data : null;
    }
    try {
      const qs = dryRun ? '?dry_run=1' : '';
      const resp = await fetchImpl(`${baseUrl}/v1/dots/maintenance${qs}`, {
        method: 'POST',
        headers: { 'X-Dots-Api-Key': apiKey },
        signal: AbortSignal.timeout(15_000),
      });
      if (!resp.ok) return null;
      return await resp.json().catch(() => null);
    } catch {
      return null;
    }
  };

  handler._handleUpstreamEvent = handleUpstreamEvent;

  return handler;
}
