import { cancelCompanionTurn, resolveOwnerAction, stoppedTurn } from './turn-control.mjs';
import { acceptsSteering, isOpenTurn } from './turn-state.mjs';
import { createCompanionStream } from './stream.mjs';
import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';

import {
  MAX_COMPANION_UPLOAD_BYTES,
  MIME_BY_EXT,
  SAFE_MEDIA_NAME,
  SAFE_THREAD_ID,
  threadForRead,
  readJsonBody,
  sendJson,
  timingSafeEqualStr,
} from './constants.mjs';
import { resolveSafeMediaPath } from './attachments.mjs';
import { BlindDoorbell } from './doorbell.mjs';
import { DotsStore } from './dots-store.mjs';
import { EmailDoorbell } from './email-doorbell.mjs';
import { listGeminiTabs } from './gemini-channels.mjs';
import { listGeminiSchedulePages, uniqueScheduledPath } from './gemini-schedule-pages.mjs';
import { createReviewSurface } from './review-surface.mjs';
import { createReviewHistory } from './review-history.mjs';
import { GeminiStore } from './gemini-store.mjs';
import { createUnifiedMcpHandler, inferCallerHint } from './mcp.mjs';
import { MuseStore } from './muse-store.mjs';
import { buildProtectedResourceMetadata, buildWwwAuthenticate, createOAuthVerifier } from './oauth.mjs';

const ALLOWED_ORIGINS = new Set([
  'https://chatgpt.com',
  'https://chat.openai.com',
  'https://muse.ai',
  'https://agent.meta.ai',
  'https://meta.ai',
  'https://platform.muse.ai',
  'https://gemini.google.com',
]);

async function writeUploadedMedia(mediaDir, body = {}) {
  const rawName = path.basename(String(body.name || 'file.bin')).replace(/[^A-Za-z0-9._-]/g, '_') || 'file.bin';
  let buf;
  if (Buffer.isBuffer(body.buffer)) {
    buf = body.buffer;
  } else {
    const b64 = String(body.data_base64 || '');
    if (!b64) return { status: 400, ok: false, data: { ok: false, error: 'EMPTY_UPLOAD' } };
    buf = Buffer.from(b64, 'base64');
  }
  if (!buf.length) return { status: 400, ok: false, data: { ok: false, error: 'EMPTY_UPLOAD' } };
  if (buf.length > MAX_COMPANION_UPLOAD_BYTES) {
    return { status: 413, ok: false, data: { ok: false, error: 'FILE_TOO_LARGE', max_bytes: MAX_COMPANION_UPLOAD_BYTES } };
  }
  const storedName = `${Date.now().toString(36)}_${crypto.randomBytes(4).toString('hex')}_${rawName}`.slice(0, 120);
  await fsp.writeFile(path.join(mediaDir, storedName), buf, { mode: 0o600 });
  const mime = String(body.mime || MIME_BY_EXT[path.extname(rawName).toLowerCase()] || 'application/octet-stream');
  return {
    status: 200,
    ok: true,
    data: {
      ok: true,
      attachment: {
        name: rawName,
        stored_name: storedName,
        size: buf.length,
        mime,
        is_image: mime.toLowerCase().startsWith('image/'),
      },
    },
  };
}

async function readSafeMediaFile(mediaDir, fname) {
  if (!SAFE_MEDIA_NAME.test(String(fname || ''))) {
    return { ok: false, status: 400, error: 'BAD_MEDIA_NAME' };
  }
  const root = path.resolve(mediaDir);
  const full = path.resolve(root, fname);
  if (!full.startsWith(`${root}${path.sep}`)) {
    return { ok: false, status: 403, error: 'FORBIDDEN' };
  }
  try {
    const buffer = await fsp.readFile(full);
    const ext = path.extname(fname).toLowerCase();
    return {
      ok: true,
      status: 200,
      contentType: MIME_BY_EXT[ext] || 'application/octet-stream',
      buffer,
    };
  } catch {
    return { ok: false, status: 404, error: 'MEDIA_NOT_FOUND' };
  }
}

function browserConfig(config) {
  if (!config.requireAuth || !config.cloudBrowserAdminToken || !config.cloudBrowserAdminUrl || !config.cloudBrowserUrl
      || config.accessProfile === 'read') throw Error('BROWSER_UNAVAILABLE');
  return config;
}

export function createCompanionsHub({
  config = {},
  onThreadDeleted = null,
  geminiTabs = () => listGeminiTabs(browserConfig(config)),
  geminiSchedules = () => listGeminiSchedulePages(browserConfig(config)),
  unattendedReview = () => false,
  oauthConfig = null,
  verifyBearerImpl = null,
  webhookTransport = undefined,
  retryDelaysMs = undefined,
  emailDoorbellTransport = undefined,
  dotsDrainDelayMs = 0,
  museDrainDelayMs = 0,
  geminiDrainDelayMs = 8000,
  geminiRetryDelaysMs = undefined,
  geminiCooldownMs = undefined,
  geminiStandbyBetweenSliceMs = 30_000,
  geminiHotHandoffFallbackMs = 8_000,
  geminiStandbyMinIdleGraceMs = 600_000,
  geminiStandbyMaxWaitSec = 55,
  geminiStandbyMaxIdleSlices = 24,
} = {}) {
  const oauthConfigPath = String(config.companionsOauthConfig || '').trim();
  const dotsStateDir = String(config.dotsStateDir || '').trim();
  const museStateDir = String(config.museStateDir || '').trim();
  const geminiStateDir = String(config.geminiStateDir || '').trim();
  const doorbellId = String(config.museDoorbellId || '').trim();

  let resolvedOauth = oauthConfig;
  if (!resolvedOauth && oauthConfigPath && fs.existsSync(oauthConfigPath)) {
    try {
      resolvedOauth = JSON.parse(fs.readFileSync(oauthConfigPath, 'utf8'));
    } catch (err) {
      console.error(`[companions] Failed to read OAuth config at ${oauthConfigPath}: ${err?.message || err}`);
    }
  }

  const dotsEnabled = Boolean(dotsStateDir);
  const museEnabled = Boolean(museStateDir);
  const geminiEnabled = Boolean(geminiStateDir);
  const enabled = Boolean(dotsEnabled || museEnabled || geminiEnabled);
  const publicMcpUrl = String(
    resolvedOauth?.public_url
    || config.companionsPublicMcpUrl
    || (config.publicOrigin ? `${String(config.publicOrigin).replace(/\/+$/, '')}/companions/mcp` : ''),
  ).trim();
  const cloudBrowserUrl = String(config.cloudBrowserUrl || '').trim();

  const verifyBearer = verifyBearerImpl || (
    resolvedOauth
      ? createOAuthVerifier(resolvedOauth, { defaultScope: 'companions' })
      : async () => ({ ok: false, reason: 'oauth_unconfigured' })
  );

  const dotsStore = dotsEnabled ? new DotsStore({ stateDir: dotsStateDir }) : null;
  const museStore = museEnabled ? new MuseStore({ stateDir: museStateDir }) : null;
  const geminiStore = geminiEnabled ? new GeminiStore({ stateDir: geminiStateDir, config }) : null;

  const dotsListeners = new Set();
  const museListeners = new Set();
  const geminiListeners = new Set();

  // Google Gemini email-based schedules enforce ~15m minimum interval per schedule.
  // Default cooldown window is 15m20s (920s) from last email-woken pickup; when cooldown-aware
  // scheduling is active, backup retries after an open-gate send are conservative (+75s, +8m, +7m).
  const DEFAULT_GEMINI_EMAIL_COOLDOWN_MS = 15 * 60 * 1000 + 20 * 1000;
  const resolvedGeminiCooldownMs = Number.isFinite(Number(geminiCooldownMs)) && Number(geminiCooldownMs) >= 0
    ? Number(geminiCooldownMs)
    : (!emailDoorbellTransport && geminiRetryDelaysMs === undefined ? DEFAULT_GEMINI_EMAIL_COOLDOWN_MS : 0);

  const DEFAULT_GEMINI_RETRY_DELAYS_MS = resolvedGeminiCooldownMs > 0
    ? [75_000, 405_000, 465_000]
    : [45_000, 135_000, 300_000, 480_000];
  const resolvedGeminiRetryDelays = Array.isArray(geminiRetryDelaysMs)
    ? geminiRetryDelaysMs.map((n) => Number(n)).filter((n) => Number.isFinite(n) && n > 0)
    : (!emailDoorbellTransport ? DEFAULT_GEMINI_RETRY_DELAYS_MS : []);

  const channels = geminiStore?.channels;
  const getGeminiLane = (tid, lane) => lane || channels.forThread(tid).id;
  const isThreadInGeminiLane = (tid, lane) => getGeminiLane(tid) === lane;
  const holdDrainTimers = new Map();
  const holdDrainingKeys = new Set();
  const geminiRetryTimers = new Map();
  const geminiPostTurnWakeTimers = new Map();
  const geminiCooldownWakeTimers = new Map();
  const geminiHotFallbackTimers = new Map();
  const geminiStandbyWaiters = new Set();
  const createGeminiLaneState = () => ({
    idleSliceCount: 0,
    lastStandbyEndAt: 0,
    standbyExplicitlyExited: false,
    warmExpireTimer: null,
    lastSentAt: null,
  });
  const geminiLaneStates = new Map();
  function getGeminiLaneState(lane = 'scheduled') {
    if (!geminiLaneStates.has(lane)) geminiLaneStates.set(lane, createGeminiLaneState());
    return geminiLaneStates.get(lane);
  }
  function countGeminiWaiters(lane = null) {
    if (!lane) return geminiStandbyWaiters.size;
    let n = 0;
    for (const w of geminiStandbyWaiters) {
      if (w.lane === lane) n += 1;
    }
    return n;
  }

  function cancelGeminiRetryTimer(threadId = 'main') {
    const tid = SAFE_THREAD_ID.test(String(threadId || '')) ? String(threadId) : 'main';
    const timer = geminiRetryTimers.get(tid);
    if (timer) {
      clearTimeout(timer);
      geminiRetryTimers.delete(tid);
    }
  }

  function cancelGeminiCooldownWakeTimer(threadId = 'main') {
    const tid = SAFE_THREAD_ID.test(String(threadId || '')) ? String(threadId) : 'main';
    const timer = geminiCooldownWakeTimers.get(tid);
    if (timer) {
      clearTimeout(timer);
      geminiCooldownWakeTimers.delete(tid);
    }
  }

  function cancelGeminiHotFallbackTimer(threadId = 'main') {
    const tid = SAFE_THREAD_ID.test(String(threadId || '')) ? String(threadId) : 'main';
    const timer = geminiHotFallbackTimers.get(tid);
    if (timer) {
      clearTimeout(timer);
      geminiHotFallbackTimers.delete(tid);
    }
  }

  function cancelGeminiPostTurnWakeTimer(threadId = 'main') {
    const tid = SAFE_THREAD_ID.test(String(threadId || '')) ? String(threadId) : 'main';
    const timer = geminiPostTurnWakeTimers.get(tid);
    if (timer) {
      clearTimeout(timer);
      geminiPostTurnWakeTimers.delete(tid);
    }
  }

  function cancelMovedGeminiWaiters() {
    for (const w of geminiStandbyWaiters) {
      if (w.threadId && getGeminiLane(w.threadId) !== w.lane) w.resolve({ woken: false, aborted: true });
    }
  }

  function wakeGeminiStandbyWaiters(lane = null) {
    const filterLane = lane;
    const waiters = Array.from(geminiStandbyWaiters).filter((w) => !filterLane || w.lane === filterLane);
    for (const w of waiters) {
      geminiStandbyWaiters.delete(w);
      clearTimeout(w.timer);
      if (w.signal && w.onAbort) {
        try { w.signal.removeEventListener('abort', w.onAbort); } catch {}
      }
      try { w.resolve({ woken: true }); } catch {}
    }
    return waiters.length;
  }

  function clearAllGeminiWakeTimers() {
    for (const timer of geminiRetryTimers.values()) clearTimeout(timer);
    geminiRetryTimers.clear();
    for (const timer of geminiPostTurnWakeTimers.values()) clearTimeout(timer);
    geminiPostTurnWakeTimers.clear();
    for (const timer of geminiCooldownWakeTimers.values()) clearTimeout(timer);
    geminiCooldownWakeTimers.clear();
    for (const timer of geminiHotFallbackTimers.values()) clearTimeout(timer);
    geminiHotFallbackTimers.clear();
    for (const st of geminiLaneStates.values()) {
      if (st.warmExpireTimer) {
        clearTimeout(st.warmExpireTimer);
        st.warmExpireTimer = null;
      }
    }
    wakeGeminiStandbyWaiters();
  }

  function cancelHoldDrainTimer(companion, threadId) {
    const key = `${companion}:${String(threadId || 'main')}`;
    const timer = holdDrainTimers.get(key);
    if (timer) {
      clearTimeout(timer);
      holdDrainTimers.delete(key);
    }
  }

  function clearAllHoldDrainTimers() {
    for (const timer of holdDrainTimers.values()) {
      clearTimeout(timer);
    }
    holdDrainTimers.clear();
    clearAllGeminiWakeTimers();
  }

  function onDotsEvent(fn) {
    if (typeof fn !== 'function') return () => {};
    dotsListeners.add(fn);
    return () => dotsListeners.delete(fn);
  }
  const formatDotsStream = createCompanionStream();
  function emitDotsEvent(event) {
    event = formatDotsStream(event, dotsStore?.state);
    for (const fn of dotsListeners) {
      try { fn(event); } catch {}
    }
    if ((event?.type === 'reply' && event?.final) || (event?.type === 'status' && event?.run?.state === 'done')) {
      const tid = String(event.threadId || event.message?.thread_id || event.run?.thread_id || 'main');
      scheduleHoldDrain('dots', tid);
    }
  }
  function onMuseEvent(fn) {
    if (typeof fn !== 'function') return () => {};
    museListeners.add(fn);
    return () => museListeners.delete(fn);
  }
  const formatMuseStream = createCompanionStream();
  function emitMuseEvent(event) {
    event = formatMuseStream(event, museStore?.state);
    for (const fn of museListeners) {
      try { fn(event); } catch {}
    }
    if ((event?.type === 'assistant_message' && event?.message?.final) || event?.type === 'interaction_resolved') {
      const tid = String(event.threadId || event.message?.thread_id || event.interaction?.thread_id || 'main');
      scheduleHoldDrain('muse', tid);
    }
  }
  function onGeminiEvent(fn) {
    if (typeof fn !== 'function') return () => {};
    geminiListeners.add(fn);
    return () => geminiListeners.delete(fn);
  }
  const formatGeminiStream = createCompanionStream();
  function emitGeminiEvent(event) {
    if (event?.run) channels.pin(event.run);
    event = formatGeminiStream(event, geminiStore?.state);
    for (const fn of geminiListeners) {
      try { fn(event); } catch {}
    }
    if ((event?.type === 'reply' && event?.final) || (event?.type === 'status' && event?.run?.state === 'done')) {
      const tid = String(event.threadId || event.message?.thread_id || event.run?.thread_id || 'main');
      scheduleHoldDrain('gemini', tid);
      scheduleGeminiPostTurnWake(tid);
      if (geminiStore) {
        const lane = getGeminiLane(tid);
        for (const t of geminiStore.state.threads || []) {
          const otherTid = String(t?.id || '');
          if (otherTid && otherTid !== tid && getGeminiLane(otherTid) === lane && findPendingGeminiWakeTarget(otherTid)) {
            scheduleGeminiPostTurnWake(otherTid);
          }
        }
      }
    }
  }

  const doorbell = museStore
    ? new BlindDoorbell({
        getSeq: () => museStore.getDoorbellSeq(),
        onStatusChange: (status) => emitMuseEvent({ type: 'hook_status', hook: status }),
        onPersist: (liveness) => museStore.updateLiveness(liveness),
      })
    : null;

  const pendingSteeringByKey = new Map();

  function steeringNote(msg) {
    return {
      message_id: msg.id,
      turn_id: msg.turn_id,
      content: String(msg.content || '').trim(),
      created_at: msg.created_at,
      ...(msg.steered_into_turn_id ? { steered_into_turn_id: msg.steered_into_turn_id } : {}),
      ...(msg.attachments?.length ? { attachments: msg.attachments } : {}),
    };
  }

  function recordSteeringNote(companion, threadId, msg) {
    if (!msg?.queued_while_running) return;
    const key = `${companion}:${threadId || 'main'}`;
    const list = pendingSteeringByKey.get(key) || [];
    list.push(steeringNote(msg));
    pendingSteeringByKey.set(key, list.slice(-10));
  }

  function removeSteeringNote(companion, threadId, messageId) {
    if (!messageId) return;
    const key = `${companion}:${threadId || 'main'}`;
    const list = pendingSteeringByKey.get(key);
    if (!list || !list.length) return;
    const next = list.filter((it) => it.message_id !== messageId);
    if (next.length) pendingSteeringByKey.set(key, next);
    else pendingSteeringByKey.delete(key);
  }

  function consumeSteeringNotes(companion, threadId, turnId = '') {
    // Bound directions belong exclusively to the receiving turn. Reading the
    // persisted message survives a reconnect and avoids a second push/pickup.
    if (threadId?.startsWith('cweb_')) {
      if (!turnId) return [];
      const { store } = getCompanionQueueContext(companion);
      return store.state.messages.filter(m => m.role === 'user' && m.thread_id === threadId
        && m.turn_status === 'steered' && m.steered_into_turn_id === turnId
        && !m.steering_synced_at).map(steeringNote);
    }
    const key = `${companion}:${threadId || 'main'}`;
    const list = pendingSteeringByKey.get(key);
    if (!list || !list.length) return [];
    pendingSteeringByKey.delete(key);
    return list;
  }

  function dispatchMuseMessage({ threadId = 'main', title = '', text = '', attachments = [], replyTo = null, taskId = '', origin = 'owner', sender = '' }) {
    const cleanTaskId = String(taskId || '').trim().slice(0, 80);
    if (cleanTaskId) {
      const existing = museStore.findUserMessageByTaskId(cleanTaskId);
      if (existing) {
        return {
          message: existing,
          deduplicated: true,
          run: museStore.state.runs[existing.thread_id] || null,
          ring: { seq: museStore.getDoorbellSeq(), woken: 0 },
        };
      }
    }
    const cleanId = SAFE_THREAD_ID.test(String(threadId || '')) ? String(threadId) : 'main';
    const existed = museStore.state.threads.some((t) => t.id === cleanId);
    const thread = museStore.ensureThread(cleanId, title);
    if (!existed) emitMuseEvent({ type: 'threads', threads: museStore.listThreads() });
    const msg = museStore.addUserMessage({ threadId: thread.id, text, attachments, replyTo, taskId: cleanTaskId, origin, sender });
    recordSteeringNote('muse', msg.thread_id, msg);
    const ring = doorbell.ring();
    emitMuseEvent({
      type: 'user_message',
      threadId: msg.thread_id,
      message: msg,
      run: museStore.state.runs[msg.thread_id] || null,
      doorbell: doorbell.getStatus(),
    });
    return {
      thread,
      message: msg,
      deduplicated: false,
      run: museStore.state.runs[msg.thread_id] || null,
      ring,
    };
  }

  function isGeminiWarmOnline(now = Date.now(), lane = 'scheduled', activeLanes = null) {
    const resolvedLane = getGeminiLane(null, lane);
    if (countGeminiWaiters(resolvedLane) > 0) return true;
    if (resolvedGeminiCooldownMs > 0 && (activeLanes ? activeLanes.has(resolvedLane) : hasAnyActiveWorkingGeminiTurn(resolvedLane))) return true;
    const st = getGeminiLaneState(resolvedLane);
    const graceMs = Math.max(0, Number(geminiStandbyBetweenSliceMs) || 0);
    return Boolean(
      !st.standbyExplicitlyExited
      && st.lastStandbyEndAt > 0
      && graceMs > 0
      && (now - st.lastStandbyEndAt) < graceMs,
    );
  }

  function getGeminiCooldownState(now = Date.now(), lane = 'scheduled') {
    const resolvedLane = getGeminiLane(null, lane);
    if (!geminiStore || resolvedGeminiCooldownMs <= 0) {
      return { lastEmailWakeAt: geminiStore?.getLiveness?.(resolvedLane)?.lastEmailWakeAt || null, cooldownEndsAtMs: 0, remainingMs: 0 };
    }
    const lastEmailWakeAt = geminiStore.getLiveness(resolvedLane).lastEmailWakeAt;
    const lastMs = lastEmailWakeAt ? Date.parse(lastEmailWakeAt) : 0;
    if (!Number.isFinite(lastMs) || lastMs <= 0) {
      return { lastEmailWakeAt: null, cooldownEndsAtMs: 0, remainingMs: 0 };
    }
    const cooldownEndsAtMs = lastMs + resolvedGeminiCooldownMs;
    const remainingMs = Math.max(0, cooldownEndsAtMs - now);
    return { lastEmailWakeAt, cooldownEndsAtMs, remainingMs };
  }

  let geminiDoorbell = null;

  const isPublicCompanionThread = (tid) => !/^cweb_/i.test(String(tid || ''));
  const isPublicCompanionInteraction = (item) => isPublicCompanionThread(item?.thread_id);
  const listPublicPendingInteractions = (store) =>
    store ? store.getInteractions(null, { onlyPending: true }).filter(isPublicCompanionInteraction) : [];
  const listPublicHoldQueues = (store) => {
    const out = {};
    for (const [tid, list] of Object.entries(store?.getAllHoldQueues?.() || {})) {
      if (isPublicCompanionThread(tid)) out[tid] = list;
    }
    return out;
  };
  const countPublicPending = (store, provider) => {
    if (!store?.state) return 0;
    const isGemini = provider === 'gemini';
    const msgs = (store.state.messages || []).filter((m) => (
      m.role === 'user'
      && isPublicCompanionThread(m.thread_id)
      && (isGemini ? (m.turn_status === 'pending' || m.turn_status === 'working') : m.turn_status === 'pending')
    )).length;
    const responses = (store.state.interactions || []).filter((i) => (
      i.status === 'resolved'
      && isPublicCompanionInteraction(i)
      && (isGemini ? !i.acknowledged_by_gemini : !i.acknowledged_by_muse)
    )).length;
    return msgs + responses;
  };

  function buildGeminiDoorbellStatus() {
    if (!geminiDoorbell) {
      return {
        configured: false,
        online: false,
        warmOnline: false,
        activeWaiters: 0,
        lastSentAt: null,
        lastPullAt: null,
        lastEmailWakeAt: null,
        cooldownEndsAt: null,
        cooldownRemainingSec: 0,
      };
    }
    const base = geminiDoorbell.getStatus();
    const now = Date.now();
    geminiStore.expireStaleWorking();
    const activeLanes = new Set();
    for (const m of geminiStore.state.messages) {
      if (m.role === 'user' && m.turn_status === 'working') activeLanes.add(getGeminiLane(m.thread_id));
    }
    for (const run of Object.values(geminiStore.state.runs)) {
      if (isFreshActiveGeminiRun(run, now)) activeLanes.add(getGeminiLane(run.thread_id));
    }
    const buildLaneSummary = (lane) => {
      const cd = getGeminiCooldownState(now, lane);
      return {
        warmOnline: isGeminiWarmOnline(now, lane, activeLanes),
        activeWaiters: countGeminiWaiters(lane),
        lastEmailWakeAt: cd.lastEmailWakeAt,
        cooldownEndsAt: cd.remainingMs > 0 ? new Date(cd.cooldownEndsAtMs).toISOString() : null,
        cooldownRemainingSec: cd.remainingMs > 0 ? Math.ceil(cd.remainingMs / 1000) : 0,
      };
    };
    const lanes = {};
    for (const r of channels.byId.values()) {
      if (r.paused) continue;
      const st = getGeminiLaneState(r.id);
      lanes[r.id] = {
        ...buildLaneSummary(r.id), tag: r.tag, bound: Boolean(r.target),
        configured: Boolean(base.configured),
        connected: !r.id.startsWith('ch_') || Boolean(r.connectedAt),
        lastSentAt: st.lastSentAt, lastPullAt: st.lastPullAt || null, lastError: st.lastError || null,
      };
    }
    const statuses = Object.values(lanes);
    const leading = lanes.agent?.cooldownRemainingSec ? lanes.agent :
      statuses.reduce((a, b) => a.cooldownRemainingSec >= b.cooldownRemainingSec ? a : b);
    return {
      ...base, lanes,
      online: Boolean(base.configured && statuses.some(s => s.connected && (s.warmOnline || !s.lastError))),
      warmOnline: statuses.some(s => s.warmOnline),
      activeWaiters: geminiStandbyWaiters.size,
      lastEmailWakeAt: leading.lastEmailWakeAt || statuses.find(s => s.lastEmailWakeAt)?.lastEmailWakeAt || null,
      cooldownEndsAt: leading.cooldownEndsAt,
      cooldownRemainingSec: leading.cooldownRemainingSec,
      ...(channels.agentTag ? { agentMainDoorbellTag: channels.agentTag } : {}),
    };
  }

  function geminiChannelsChanged(linkedId) {
    cancelMovedGeminiWaiters();
    emitGeminiEvent({ type: 'threads', threads: geminiStore.listThreads() });
    emitGeminiDoorbellStatus();
    if (!linkedId) return;
    for (const run of Object.values(geminiStore.state.runs || {})) {
      if (run && channels.forThread(run.thread_id).id === linkedId) {
        emitGeminiEvent({ type: 'status', threadId: run.thread_id, run });
      }
    }
  }

  // Coalesce parallel discoveries. Never overwrite a manual link or commit
  // a result after a topic changed during the scan.
  let scheduleLookup;
  async function matchGeminiSchedule(id, allowed = () => true) {
    const route = channels.byId.get(id);
    if (!route || route.paused || !allowed()) throw Error('INVALID_CHANNEL');
    if (route.target) throw Error('CONVERSATION_ALREADY_BOUND');
    scheduleLookup ??= Promise.resolve().then(geminiSchedules)
      .catch(() => { throw Error('BROWSER_UNAVAILABLE'); })
      .finally(() => { scheduleLookup = null; });
    const path = uniqueScheduledPath(await scheduleLookup, route.tag);
    const current = channels.byId.get(id);
    if (!current || current.paused || current.threadId !== route.threadId || !allowed()) throw Error('TAB_CHANGED');
    if (current.target) throw Error('CONVERSATION_ALREADY_BOUND');
    if (!path || [...channels.byId.values()].some(r => r.id !== id && r.tag === route.tag)) {
      throw Error('SCHEDULE_NOT_FOUND');
    }
    channels.bind(id, path, { automatic: true });
    await geminiStore.flush({ verify: true });
    geminiChannelsChanged(id);
    return channels.byId.get(id);
  }

  function emitGeminiDoorbellStatus() {
    if (!geminiDoorbell) return;
    emitGeminiEvent({ type: 'doorbell', doorbell: buildGeminiDoorbellStatus() });
  }

  geminiDoorbell = geminiStore
    ? new EmailDoorbell({
        apiKey: config.geminiResendApiKey,
        apiKeyFile: config.geminiResendKeyFile,
        ...(config.geminiSmtpConfigFile !== undefined
          ? { smtpConfigFile: config.geminiSmtpConfigFile }
          : (emailDoorbellTransport ? { smtpConfigFile: '' } : {})),
        from: config.geminiDoorbellFrom,
        to: config.geminiDoorbellTo,
        getSeq: () => geminiStore.getDoorbellSeq(),
        ...(emailDoorbellTransport ? { fetchImpl: emailDoorbellTransport } : {}),
        onStatusChange: () => emitGeminiDoorbellStatus(),
      })
    : null;
  if (geminiDoorbell && geminiStore) {
    const rawRing = geminiDoorbell.ring.bind(geminiDoorbell);
    geminiDoorbell.ring = async (opts = {}) => {
      const tid = SAFE_THREAD_ID.test(String(opts?.threadId || '')) ? String(opts.threadId) : 'main';
      const lane = getGeminiLane(tid);
      const subjectTag = channels.forThread(tid).tag;
      const ring = await rawRing({ ...opts, threadId: tid, subjectTag, channelId: lane });
      if (getGeminiLane(tid) !== lane) return ring;
      getGeminiLaneState(lane).lastError = ring.ok ? null : ring.error;
      if (ring?.ok) {
        const sentAt = ring.sentAt || new Date().toISOString();
        getGeminiLaneState(lane).lastSentAt = sentAt;
        geminiStore.recordPendingEmailSignal(sentAt, lane);
      }
      emitGeminiDoorbellStatus();
      return ring;
    };
  }

  function recordGeminiStandbyWork(threadId = 'main', { lane = null } = {}) {
    const resolvedLane = getGeminiLane(threadId, lane);
    getGeminiLaneState(resolvedLane).idleSliceCount = 0;
    if (threadId && SAFE_THREAD_ID.test(String(threadId))) {
      cancelGeminiHotFallbackTimer(String(threadId));
    }
  }

  function armGeminiWarmGrace(lane = 'scheduled', { emit = false } = {}) {
    const resolvedLane = getGeminiLane(null, lane);
    const st = getGeminiLaneState(resolvedLane);
    st.standbyExplicitlyExited = false;
    st.lastStandbyEndAt = Date.now();
    const graceMs = Math.max(0, Number(geminiStandbyBetweenSliceMs) || 0);
    if (countGeminiWaiters(resolvedLane) === 0 && graceMs > 0) {
      clearTimeout(st.warmExpireTimer);
      st.warmExpireTimer = setTimeout(() => {
        st.warmExpireTimer = null;
        if (countGeminiWaiters(resolvedLane) === 0 && !hasAnyActiveWorkingGeminiTurn(resolvedLane)) {
          st.lastStandbyEndAt = 0;
        }
        emitGeminiDoorbellStatus();
      }, graceMs + 30);
      st.warmExpireTimer.unref?.();
      if (emit) emitGeminiDoorbellStatus();
    } else {
      emitGeminiDoorbellStatus();
    }
  }

  function getGeminiStandbyAdvice(threadId = 'main', { resetIdleSlices = false, bumpIdleSlice = false, lane = null, immediate = false } = {}) {
    if (!geminiStore) {
      return { should_standby: false, cooldown_remaining_sec: 0, recommended_wait_seconds: 0 };
    }
    const resolvedLane = getGeminiLane(threadId, lane);
    const st = getGeminiLaneState(resolvedLane);
    const hadActiveStandbyLoop = st.lastStandbyEndAt > 0 && !st.standbyExplicitlyExited;
    if (resetIdleSlices) {
      st.idleSliceCount = 0;
    }
    if (bumpIdleSlice) {
      st.idleSliceCount += 1;
    }
    const threadHint = channels.hint(resolvedLane);
    if (immediate) {
      if (hadActiveStandbyLoop) armGeminiWarmGrace(resolvedLane, { emit: true });
      return {
        should_standby: true,
        immediate: true,
        cooldown_remaining_sec: 0,
        standby_remaining_sec: 0,
        recommended_wait_seconds: 0,
        idle_slices: 0,
        next_after_seq: 0,
        ...threadHint,
      };
    }
    const idleSlices = st.idleSliceCount;
    const maxSlices = Math.max(1, Number(geminiStandbyMaxIdleSlices) || 18);
    const now = Date.now();
    const cd = getGeminiCooldownState(now, resolvedLane);
    let lastReplyMs = 0;
    for (let i = geminiStore.state.messages.length - 1; i >= 0; i -= 1) {
      const m = geminiStore.state.messages[i];
      if (m.role === 'assistant' && !m.streaming && !stoppedTurn(m) && !m.proactive && isThreadInGeminiLane(m.thread_id, resolvedLane)) {
        const ts = Date.parse(m.updated_at || m.created_at || '') || 0;
        if (ts > lastReplyMs) lastReplyMs = ts;
      }
    }
    const minGraceMs = Math.max(0, Number(geminiStandbyMinIdleGraceMs) || 0);
    const idleGraceRemainingMs = lastReplyMs > 0 ? Math.max(0, (lastReplyMs + minGraceMs) - now) : 0;
    const targetHoldMs = Math.max(cd.remainingMs, idleGraceRemainingMs);
    const maxWaitSec = Math.max(1, Math.min(55, Number(geminiStandbyMaxWaitSec) || 50));
    const currentSeq = geminiStore.getDoorbellSeq();

    if (targetHoldMs <= 200 || idleSlices >= maxSlices) {
      st.standbyExplicitlyExited = true;
      st.lastStandbyEndAt = 0;
      if (st.warmExpireTimer) {
        clearTimeout(st.warmExpireTimer);
        st.warmExpireTimer = null;
      }
      emitGeminiDoorbellStatus();
      return {
        should_standby: false,
        cooldown_remaining_sec: Math.ceil(cd.remainingMs / 1000),
        standby_remaining_sec: 0,
        recommended_wait_seconds: 0,
        idle_slices: idleSlices,
        next_after_seq: currentSeq,
        ...threadHint,
      };
    }

    if (resetIdleSlices && hadActiveStandbyLoop) {
      armGeminiWarmGrace(resolvedLane, { emit: true });
    }
    const recommendedWaitSec = Math.max(1, Math.min(maxWaitSec, Math.ceil(targetHoldMs / 1000)));
    return {
      should_standby: true,
      cooldown_remaining_sec: Math.ceil(cd.remainingMs / 1000),
      standby_remaining_sec: Math.ceil(targetHoldMs / 1000),
      recommended_wait_seconds: recommendedWaitSec,
      idle_slices: idleSlices,
      next_after_seq: currentSeq,
      ...threadHint,
    };
  }

  function waitGeminiStandby({ waitSec = 50, threadId = 'main', lane = null, signal = null } = {}) {
    const resolvedLane = getGeminiLane(threadId, lane);
    const st = getGeminiLaneState(resolvedLane);
    const maxWaitSec = Math.max(1, Math.min(55, Number(geminiStandbyMaxWaitSec) || 50));
    const boundedMs = Math.max(40, Math.min(maxWaitSec * 1000, Math.round((Number(waitSec) || maxWaitSec) * 1000)));
    st.standbyExplicitlyExited = false;
    if (st.warmExpireTimer) {
      clearTimeout(st.warmExpireTimer);
      st.warmExpireTimer = null;
    }
    return new Promise((resolve) => {
      if (signal?.aborted) {
        resolve({ woken: false, aborted: true });
        return;
      }
      const waiter = {
        threadId: threadId || '',
        lane: resolvedLane,
        signal,
        onAbort: null,
        timer: null,
        resolve: (val) => {
          finish(val);
        },
      };
      let done = false;
      function finish(val) {
        if (done) return;
        done = true;
        clearTimeout(waiter.timer);
        if (signal && waiter.onAbort) {
          try { signal.removeEventListener('abort', waiter.onAbort); } catch {}
        }
        geminiStandbyWaiters.delete(waiter);
        if (val?.aborted) {
          if (countGeminiWaiters(resolvedLane) === 0) {
            st.standbyExplicitlyExited = true;
            st.lastStandbyEndAt = 0;
            if (st.warmExpireTimer) {
              clearTimeout(st.warmExpireTimer);
              st.warmExpireTimer = null;
            }
          }
          emitGeminiDoorbellStatus();
          resolve(val);
          return;
        }
        if (st.standbyExplicitlyExited) {
          emitGeminiDoorbellStatus();
        } else {
          armGeminiWarmGrace(resolvedLane);
        }
        resolve(val);
      }
      waiter.timer = setTimeout(() => finish({ woken: false }), boundedMs);
      waiter.timer.unref?.();
      if (signal && typeof signal.addEventListener === 'function') {
        waiter.onAbort = () => finish({ woken: false, aborted: true });
        signal.addEventListener('abort', waiter.onAbort, { once: true });
      }
      geminiStandbyWaiters.add(waiter);
      emitGeminiDoorbellStatus();
    });
  }

  const PROACTIVE_GEMINI_RUN_WARM_MS = 180_000;

  function isFreshActiveGeminiRun(run, nowMs = Date.now()) {
    if (!run || !['working', 'thinking'].includes(run.state)) return false;
    const ts = Date.parse(run.updated_at || run.started_at || '') || 0;
    return ts > 0 && (nowMs - ts) < PROACTIVE_GEMINI_RUN_WARM_MS;
  }

  function hasAnyActiveWorkingGeminiTurn(lane = null) {
    if (!geminiStore) return false;
    geminiStore.expireStaleWorking();
    const checkLane = lane;
    if (geminiStore.state.messages.some((m) => m.role === 'user' && m.turn_status === 'working' && (!checkLane || isThreadInGeminiLane(m.thread_id, checkLane)))) {
      return true;
    }
    const nowMs = Date.now();
    return Object.entries(geminiStore.state.runs || {}).some(([tid, r]) => (!checkLane || isThreadInGeminiLane(tid, checkLane)) && isFreshActiveGeminiRun(r, nowMs));
  }

  function hasActiveWorkingGeminiTurn(threadId = 'main') {
    if (!geminiStore) return false;
    const tid = SAFE_THREAD_ID.test(String(threadId || '')) ? String(threadId) : 'main';
    geminiStore.expireStaleWorking();
    if (geminiStore.state.messages.some((m) => m.thread_id === tid && m.role === 'user' && m.turn_status === 'working')) {
      return true;
    }
    return isFreshActiveGeminiRun(geminiStore.state.runs?.[tid]);
  }

  function findPendingGeminiWakeTarget(threadId = 'main') {
    if (!geminiStore) return null;
    const tid = SAFE_THREAD_ID.test(String(threadId || '')) ? String(threadId) : 'main';
    let latestMsg = null;
    for (let i = geminiStore.state.messages.length - 1; i >= 0; i -= 1) {
      const m = geminiStore.state.messages[i];
      if (m.thread_id === tid && m.role === 'user' && m.turn_status === 'pending' && !m.picked_up_at) {
        latestMsg = m;
        break;
      }
    }
    let latestInteraction = null;
    for (let i = geminiStore.state.interactions.length - 1; i >= 0; i -= 1) {
      const item = geminiStore.state.interactions[i];
      if (item.thread_id === tid && item.status === 'resolved' && !item.acknowledged_by_gemini) {
        latestInteraction = item;
        break;
      }
    }
    if (!latestMsg && !latestInteraction) return null;
    const msgSeq = Number(latestMsg?.doorbell_seq) || 0;
    const intSeq = Number(latestInteraction?.response_doorbell_seq) || 0;
    if (latestInteraction && intSeq > msgSeq) {
      return { seq: intSeq, messageId: null, interactionId: latestInteraction.id };
    }
    return { seq: msgSeq || geminiStore.getDoorbellSeq(), messageId: latestMsg?.id || null, interactionId: null };
  }

  function recordGeminiRetryDelivery(threadId, target, ring, stepNote = '') {
    if (!geminiStore || !ring) return;
    const tid = SAFE_THREAD_ID.test(String(threadId || '')) ? String(threadId) : 'main';
    let updatedMsg = null;
    if (target?.messageId) {
      const prev = geminiStore.state.messages.find((m) => m.id === target.messageId);
      if (prev && prev.turn_status === 'pending') {
        const isPrevHot = prev.delivery?.provider === 'hot_standby';
        const prevDelivered = isPrevHot ? 0 : (Number(prev.delivery?.deliveredCount) || 0);
        const prevFailed = Number(prev.delivery?.failedCount) || 0;
        updatedMsg = geminiStore.updateMessageDelivery(prev.id, {
          status: ring.ok ? 'delivered' : (prevDelivered > 0 ? 'delivered' : ring.status),
          provider: ring.provider || (isPrevHot ? null : prev.delivery?.provider) || null,
          providerLabel: ring.providerLabel || (isPrevHot ? '' : prev.delivery?.providerLabel) || '',
          deliveredCount: ring.ok ? prevDelivered + 1 : prevDelivered,
          failedCount: ring.ok ? prevFailed : prevFailed + 1,
          scheduledWakeAt: null,
          ...(ring.id ? { eventId: ring.id } : {}),
          lastError: ring.ok ? null : ring.error,
          ...(ring.ok && ring.sentAt ? { deliveredAt: ring.sentAt } : {}),
        });
      }
    }
    const run = geminiStore.state.runs[tid];
    if (stepNote && run && ['queued', 'dispatched'].includes(run.state)) {
      const now = new Date().toISOString();
      delete run.cooldown_wake_at;
      run.steps = [...(run.steps || []).slice(-23), { text: stepNote, at: now }];
      run.updated_at = now;
      void geminiStore.save();
    }
    if (updatedMsg) {
      emitGeminiEvent({
        type: 'message_updated',
        threadId: tid,
        message: updatedMsg,
        run: geminiStore.state.runs[tid] || null,
      });
    }
  }

  function scheduleGeminiPendingRetries(threadId = 'main', { startStep = 0 } = {}) {
    const tid = SAFE_THREAD_ID.test(String(threadId || '')) ? String(threadId) : 'main';
    cancelGeminiRetryTimer(tid);
    if (!geminiStore || !geminiDoorbell || !resolvedGeminiRetryDelays.length) return;
    if (startStep < 0 || startStep >= resolvedGeminiRetryDelays.length) return;
    if (!findPendingGeminiWakeTarget(tid)) return;

    const delayMs = resolvedGeminiRetryDelays[startStep];
    const timer = setTimeout(async () => {
      geminiRetryTimers.delete(tid);
      try {
        geminiStore.expireStaleWorking();
        const target = findPendingGeminiWakeTarget(tid);
        if (!target) return;
        const lane = getGeminiLane(tid);
        if (isGeminiWarmOnline(Date.now(), lane)) {
          wakeGeminiStandbyWaiters(lane);
          return;
        }
        if (!hasAnyActiveWorkingGeminiTurn(lane)) {
          const ring = await geminiDoorbell.ring({
            threadId: tid,
            kind: 'retry',
            seq: target.seq,
            attempt: startStep + 1,
          });
          recordGeminiRetryDelivery(
            tid,
            target,
            ring,
            ring.ok ? `未检测到接单，已自动补发第 ${startStep + 1} 次唤醒信标` : '',
          );
        }
        if (startStep + 1 < resolvedGeminiRetryDelays.length && findPendingGeminiWakeTarget(tid)) {
          scheduleGeminiPendingRetries(tid, { startStep: startStep + 1 });
        }
      } catch {}
    }, delayMs);
    timer.unref?.();
    geminiRetryTimers.set(tid, timer);
  }

  function armGeminiCooldownWakeTimer(threadId = 'main', delayMs = 0) {
    const tid = SAFE_THREAD_ID.test(String(threadId || '')) ? String(threadId) : 'main';
    cancelGeminiRetryTimer(tid);
    cancelGeminiCooldownWakeTimer(tid);
    if (!geminiStore || !geminiDoorbell) return;
    const boundedDelay = Math.max(25, Math.round(Number(delayMs) || 0));
    const timer = setTimeout(async () => {
      geminiCooldownWakeTimers.delete(tid);
      try {
        geminiStore.expireStaleWorking();
        const pendingTarget = findPendingGeminiWakeTarget(tid);
        if (!pendingTarget) { emitGeminiDoorbellStatus(); return; }
        const lane = getGeminiLane(tid);
        if (isGeminiWarmOnline(Date.now(), lane)) {
          wakeGeminiStandbyWaiters(lane);
          armGeminiHotHandoffFallback(tid, pendingTarget.messageId);
          emitGeminiDoorbellStatus();
          return;
        }
        if (hasAnyActiveWorkingGeminiTurn(lane)) { emitGeminiDoorbellStatus(); return; }
        const ring = await geminiDoorbell.ring({ threadId: tid, kind: 'cooldown_wake', seq: pendingTarget.seq });
        recordGeminiRetryDelivery(tid, pendingTarget, ring, ring.ok ? '邮件冷却结束，已发送唤醒邮件' : '');
        emitGeminiDoorbellStatus();
        if (ring.ok) scheduleGeminiPendingRetries(tid, { startStep: 0 });
      } catch {}
    }, boundedDelay);
    timer.unref?.();
    geminiCooldownWakeTimers.set(tid, timer);
  }

  async function deliverOrScheduleGeminiEmailWake(threadId = 'main', { kind = 'message', targetMsgId = null, forceImmediate = false, stepNoteOnSend = '' } = {}) {
    if (!geminiStore || !geminiDoorbell) {
      return { ok: false, status: 'unconfigured', provider: null, providerLabel: '', error: 'GEMINI_DISABLED' };
    }
    const tid = SAFE_THREAD_ID.test(String(threadId || '')) ? String(threadId) : 'main';
    cancelGeminiHotFallbackTimer(tid);
    const target = findPendingGeminiWakeTarget(tid);
    const targetMsg = targetMsgId
      ? geminiStore.state.messages.find((m) => m.id === targetMsgId)
      : (target?.messageId ? geminiStore.state.messages.find((m) => m.id === target.messageId) : null);
    const seq = targetMsg?.doorbell_seq || target?.seq || geminiStore.getDoorbellSeq();

    const lane = getGeminiLane(tid);
    const cd = forceImmediate ? { remainingMs: 0, cooldownEndsAtMs: 0 } : getGeminiCooldownState(Date.now(), lane);
    if (cd.remainingMs > 0) {
      cancelGeminiRetryTimer(tid);
      cancelGeminiCooldownWakeTimer(tid);
      const wakeIso = new Date(cd.cooldownEndsAtMs).toISOString();
      const configuredLabel = geminiDoorbell.getConfiguredProviderLabel() || '';
      const configuredProvider = configuredLabel.includes('SMTP') ? 'smtp' : (configuredLabel === 'Resend' ? 'resend' : null);
      const isWorkingNow = hasAnyActiveWorkingGeminiTurn(lane);
      const statusText = isWorkingNow
        ? '当前回合执行完将通过 MCP 热态直通接单（邮件冷却兜底已预约）…'
        : '邮件唤醒冷却中，结束后自动投递…';
      const stepText = isWorkingNow
        ? '当前会话运行中，完成后优先走 MCP 热态直通；若提前离线将在冷却结束时自动补发邮件信标'
        : '邮件唤醒仍在冷却，已预约下一次投递';

      let updated = targetMsg;
      if (targetMsg && targetMsg.turn_status === 'pending') {
        updated = geminiStore.updateMessageDelivery(targetMsg.id, {
          status: 'cooldown_scheduled',
          provider: configuredProvider,
          providerLabel: configuredLabel,
          scheduledWakeAt: wakeIso,
          lastError: null,
          statusText,
          stepText,
        });
        emitGeminiEvent({
          type: 'message_updated',
          threadId: tid,
          message: updated,
          run: geminiStore.state.runs[tid] || null,
        });
      }
      emitGeminiDoorbellStatus();

      armGeminiCooldownWakeTimer(tid, cd.remainingMs);

      return {
        ok: true,
        status: 'cooldown_scheduled',
        provider: configuredProvider,
        providerLabel: configuredLabel,
        seq,
        scheduledWakeAt: wakeIso,
        cooldownRemainingMs: cd.remainingMs,
      };
    }

    cancelGeminiCooldownWakeTimer(tid);
    const ring = await geminiDoorbell.ring({ threadId: tid, kind, seq });
    if (targetMsg && targetMsg.turn_status === 'pending') {
      const isPrevHot = targetMsg.delivery?.provider === 'hot_standby';
      const prevDelivered = isPrevHot ? 0 : (Number(targetMsg.delivery?.deliveredCount) || 0);
      const prevFailed = Number(targetMsg.delivery?.failedCount) || 0;
      const updated = geminiStore.updateMessageDelivery(targetMsg.id, {
        status: ring.status,
        provider: ring.provider || null,
        providerLabel: ring.providerLabel || '',
        deliveredCount: ring.ok ? prevDelivered + 1 : prevDelivered,
        failedCount: ring.ok ? prevFailed : prevFailed + 1,
        scheduledWakeAt: null,
        eventId: ring.id,
        lastError: ring.error,
        deliveredAt: ring.ok ? ring.sentAt : null,
      });
      if (stepNoteOnSend) {
        const run = geminiStore.state.runs[tid];
        if (run && ['queued', 'dispatched'].includes(run.state)) {
          const now = new Date().toISOString();
          run.steps = [...(run.steps || []).slice(-23), { text: stepNoteOnSend, at: now }];
          run.updated_at = now;
          void geminiStore.save();
        }
      }
      emitGeminiEvent({
        type: 'message_updated',
        threadId: tid,
        message: updated,
        run: geminiStore.state.runs[tid] || null,
      });
    } else if (target) {
      recordGeminiRetryDelivery(tid, target, ring, stepNoteOnSend);
    }
    if (ring.ok) {
      scheduleGeminiPendingRetries(tid, { startStep: 0 });
    }
    return ring;
  }

  function armGeminiHotHandoffFallback(threadId = 'main', targetMsgId = null) {
    const tid = SAFE_THREAD_ID.test(String(threadId || '')) ? String(threadId) : 'main';
    cancelGeminiHotFallbackTimer(tid);
    const fallbackMs = Math.max(40, Number(geminiHotHandoffFallbackMs) || 8_000);
    const timer = setTimeout(() => {
      geminiHotFallbackTimers.delete(tid);
      if (!geminiStore) return;
      geminiStore.expireStaleWorking();
      const pendingTarget = findPendingGeminiWakeTarget(tid);
      if (!pendingTarget) return;
      const lane = getGeminiLane(tid);
      if (hasAnyActiveWorkingGeminiTurn(lane)) {
        armGeminiHotHandoffFallback(tid, targetMsgId || pendingTarget.messageId);
        return;
      }
      const fallbackSt = getGeminiLaneState(lane);
      fallbackSt.standbyExplicitlyExited = true;
      fallbackSt.lastStandbyEndAt = 0;
      emitGeminiDoorbellStatus();
      void deliverOrScheduleGeminiEmailWake(tid, {
        kind: 'message',
        targetMsgId: targetMsgId || pendingTarget.messageId,
        stepNoteOnSend: 'MCP 热态连接已离线，已自动切换为邮件信标唤醒',
      });
    }, fallbackMs);
    timer.unref?.();
    geminiHotFallbackTimers.set(tid, timer);
  }

  function scheduleGeminiPostTurnWake(threadId = 'main') {
    if (!geminiStore || !geminiDoorbell) return;
    const tid = SAFE_THREAD_ID.test(String(threadId || '')) ? String(threadId) : 'main';
    if (geminiStore.getHoldQueue(tid).length > 0) return;
    if (!findPendingGeminiWakeTarget(tid)) return;

    cancelGeminiPostTurnWakeTimer(tid);
    cancelGeminiRetryTimer(tid);
    const delayMs = Math.max(0, Number(geminiDrainDelayMs) || 0);
    const timer = setTimeout(async () => {
      geminiPostTurnWakeTimers.delete(tid);
      try {
        geminiStore.expireStaleWorking();
        const lane = getGeminiLane(tid);
        if (hasAnyActiveWorkingGeminiTurn(lane)) return;
        if (geminiStore.getHoldQueue(tid).length > 0) return;
        const target = findPendingGeminiWakeTarget(tid);
        if (!target) return;
        if (isGeminiWarmOnline(Date.now(), lane)) {
          wakeGeminiStandbyWaiters(lane);
          armGeminiHotHandoffFallback(tid, target.messageId);
          return;
        }
        await deliverOrScheduleGeminiEmailWake(tid, {
          kind: 'drain',
          targetMsgId: target.messageId,
          stepNoteOnSend: '上一轮已完成，已自动补发排队消息唤醒信标',
        });
      } catch {}
    }, delayMs);
    timer.unref?.();
    geminiPostTurnWakeTimers.set(tid, timer);
  }

  async function dispatchGeminiMessage({ threadId = 'main', title = '', text = '', attachments = [], replyTo = null, taskId = '', origin = 'owner', sender = '' }) {
    const cleanTaskId = String(taskId || '').trim().slice(0, 80);
    if (cleanTaskId) {
      const existing = geminiStore.findUserMessageByTaskId(cleanTaskId);
      if (existing) {
        return {
          message: existing,
          deduplicated: true,
          run: geminiStore.state.runs[existing.thread_id] || null,
          delivery: existing.delivery || { status: 'delivered', seq: existing.doorbell_seq },
        };
      }
    }
    const cleanId = SAFE_THREAD_ID.test(String(threadId || '')) ? String(threadId) : 'main';
    const existed = geminiStore.state.threads.some((t) => t.id === cleanId);
    const thread = geminiStore.ensureThread(cleanId, title);
    if (!existed) emitGeminiEvent({ type: 'threads', threads: geminiStore.listThreads() });
    const lane = getGeminiLane(thread.id);
    const useHotStandby = isGeminiWarmOnline(Date.now(), lane);
    const msg = geminiStore.addUserMessage({
      threadId: thread.id,
      text,
      attachments,
      replyTo,
      taskId: cleanTaskId,
      origin,
      sender,
      providerLabel: useHotStandby ? 'MCP 热态直连' : (geminiDoorbell?.getConfiguredProviderLabel?.() || ''),
      deliveryMode: useHotStandby ? 'hot_standby' : 'email',
    });
    recordSteeringNote('gemini', msg.thread_id, msg);
    emitGeminiEvent({
      type: 'user_message',
      threadId: msg.thread_id,
      message: msg,
      run: geminiStore.state.runs[msg.thread_id] || null,
    });

    if (useHotStandby) {
      const now = new Date().toISOString();
      const updated = geminiStore.updateMessageDelivery(msg.id, {
        status: 'delivered',
        provider: 'hot_standby',
        providerLabel: 'MCP 热态直连',
        deliveredCount: 0,
        failedCount: 0,
        scheduledWakeAt: null,
        lastError: null,
        deliveredAt: now,
      });
      const woken = wakeGeminiStandbyWaiters(lane);
      emitGeminiEvent({
        type: 'message_updated',
        threadId: msg.thread_id,
        message: updated,
        run: geminiStore.state.runs[msg.thread_id] || null,
      });
      armGeminiHotHandoffFallback(msg.thread_id, msg.id);
      return {
        thread,
        message: updated,
        deduplicated: false,
        run: geminiStore.state.runs[msg.thread_id] || null,
        delivery: {
          ok: true,
          status: 'delivered',
          provider: 'hot_standby',
          providerLabel: 'MCP 热态直连',
          wokenWaiters: woken,
          seq: msg.doorbell_seq,
          sentAt: now,
        },
      };
    }

    const delivery = await deliverOrScheduleGeminiEmailWake(msg.thread_id, {
      kind: 'message',
      targetMsgId: msg.id,
    });
    const refreshed = geminiStore.getMessageById(msg.id) || msg;
    return {
      thread,
      message: refreshed,
      deduplicated: false,
      run: geminiStore.state.runs[msg.thread_id] || null,
      delivery,
    };
  }

  const GEMINI_MEDIA_TOKEN_TTL_MS = 60_000;
  const geminiMediaTokens = new Map();

  function sweepExpiredGeminiMediaTokens(now = Date.now()) {
    for (const [tok, entry] of geminiMediaTokens.entries()) {
      if (!entry || now > entry.expiresAt) geminiMediaTokens.delete(tok);
    }
    while (geminiMediaTokens.size > 128) {
      const oldest = geminiMediaTokens.keys().next().value;
      if (!oldest) break;
      geminiMediaTokens.delete(oldest);
    }
  }

  function issueGeminiMediaUrl({ storedName, mime = 'application/octet-stream', name = '' } = {}) {
    if (!geminiStore || !storedName || !SAFE_MEDIA_NAME.test(String(storedName))) return null;
    if (!URL.canParse(publicMcpUrl) || !/^https?:/i.test(publicMcpUrl)) return null;
    const origin = new URL(publicMcpUrl).origin;
    sweepExpiredGeminiMediaTokens();
    const token = crypto.randomBytes(32).toString('base64url');
    geminiMediaTokens.set(token, {
      storedName: String(storedName),
      mime: String(mime || 'application/octet-stream'),
      name: String(name || storedName),
      expiresAt: Date.now() + GEMINI_MEDIA_TOKEN_TTL_MS,
    });
    return `${origin}/companions/gemini-media/${token}`;
  }

  const reviewHistory = createReviewHistory({
    directory: config.stateDir,
    onChange(provider, run, status) {
      const emit = { dots: emitDotsEvent, muse: emitMuseEvent, gemini: emitGeminiEvent }[provider];
      emit?.({ type: 'review_status', threadId: run.thread_id, turnId: run.turn_id, native_approval: status });
    },
  });
  const mcp = createUnifiedMcpHandler({
    reviewHistory, unattendedReview,
    dotsStore,
    museStore,
    emitDotsEvent,
    onDotsEvent,
    emitMuseEvent,
    onMuseEvent,
    dispatchMuseMessage: museStore ? dispatchMuseMessage : null,
    getMuseDoorbellStatus: () => (doorbell ? doorbell.getStatus() : { online: false, activeWaiters: 0, lastPollAt: null }),
    recordMuseActivity: () => doorbell?.recordMcpActivity(),
    geminiStore,
    emitGeminiEvent,
    onGeminiEvent,
    dispatchGeminiMessage: geminiStore ? dispatchGeminiMessage : null,
    getGeminiDoorbellStatus: () => buildGeminiDoorbellStatus(),
    recordGeminiPull: ({ afterSeq = 0, manualPeek = false, threadId = null, lane = null } = {}) => {
      const resolvedLane = getGeminiLane(threadId, lane);
      const wasWarmBeforePull = isGeminiWarmOnline(Date.now(), resolvedLane);
      const prevSentAt = getGeminiLaneState(resolvedLane).lastSentAt
        || geminiStore?.getLiveness(resolvedLane).pendingEmailSentAt
        || null;
      const prevSentMs = prevSentAt ? Date.parse(prevSentAt) : 0;
      getGeminiLaneState(resolvedLane).lastPullAt = new Date().toISOString();
      geminiDoorbell?.recordPull();
      let consumedColdEmailWake = false;
      if (geminiStore) {
        if (!manualPeek && !wasWarmBeforePull && Number(afterSeq) === 0 && resolvedGeminiCooldownMs > 0) {
          const hadUnconsumed = geminiStore.consumePendingEmailSignal(new Date().toISOString(), resolvedLane);
          const hasRecentEmailBeacon = Number.isFinite(prevSentMs) && prevSentMs > 0 && (Date.now() - prevSentMs) <= 60 * 60 * 1000;
          if (hadUnconsumed) {
            consumedColdEmailWake = true;
            emitGeminiDoorbellStatus();
          } else if (hasRecentEmailBeacon) {
            // Delayed Google email-schedule execution firing cold on an already-drained queue
            // still consumes Google's 15m schedule quota starting right now.
            const anyPendingInLane = (geminiStore.state.threads || []).some(
              (t) => isThreadInGeminiLane(t.id, resolvedLane) && Boolean(findPendingGeminiWakeTarget(t.id)),
            );
            if (!anyPendingInLane) {
              geminiStore.recordEmailWake(new Date().toISOString(), resolvedLane);
              consumedColdEmailWake = true;
              emitGeminiDoorbellStatus();
            }
          }
        }
        for (const t of geminiStore.state.threads || []) {
          if (isThreadInGeminiLane(t.id, resolvedLane) && !findPendingGeminiWakeTarget(t.id)) {
            cancelGeminiRetryTimer(t.id);
            cancelGeminiCooldownWakeTimer(t.id);
            cancelGeminiHotFallbackTimer(t.id);
            cancelGeminiPostTurnWakeTimer(t.id);
          }
        }
      }
      return { wasWarmBeforePull, consumedColdEmailWake };
    },
    waitGeminiStandby: geminiStore ? waitGeminiStandby : null,
    getGeminiStandbyAdvice: geminiStore ? getGeminiStandbyAdvice : null,
    recordGeminiStandbyWork: geminiStore ? recordGeminiStandbyWork : null,
    issueGeminiMediaUrl: geminiStore ? issueGeminiMediaUrl : null,
    onGeminiChannelsChanged: geminiChannelsChanged,
    consumeSteeringNotes,
    webhookTransport,
    retryDelaysMs,
  });

  async function dispatchDotsMessage({ threadId = 'main', title = '', text = '', attachments = [], replyTo = null, taskId = '' }) {
    const existed = dotsStore.state.threads.some((t) => t.id === threadId);
    const thread = dotsStore.ensureThread(threadId, title);
    if (!existed) emitDotsEvent({ type: 'threads', threads: dotsStore.listThreads() });
    const msg = dotsStore.addUserMessage({ threadId: thread.id, text, attachments, replyTo, taskId, origin: 'owner' });
    recordSteeringNote('dots', thread.id, msg);
    emitDotsEvent({ type: 'user_message', threadId: thread.id, message: msg, run: dotsStore.state.runs[thread.id] || null });

    const delivery = await mcp.dispatchDotsEvent('message.created', thread.id, {
      thread_id: thread.id,
      thread_title: thread.title,
      message_id: msg.id,
      turn_id: msg.turn_id,
      text: msg.content,
      has_attachments: msg.attachments.length > 0,
      attachment_count: msg.attachments.length,
      created_at: msg.created_at,
    });
    const updated = dotsStore.updateMessageDelivery(msg.id, {
      status: delivery.status,
      deliveredCount: delivery.deliveredCount,
      failedCount: delivery.failedCount,
      eventId: delivery.eventId,
      lastError: delivery.lastError,
      deliveredAt: delivery.status === 'delivered' ? new Date().toISOString() : null,
    });
    emitDotsEvent({ type: 'message_updated', threadId: thread.id, message: updated, run: dotsStore.state.runs[thread.id] || null });
    return {
      thread,
      message: updated,
      run: dotsStore.state.runs[thread.id] || null,
      delivery,
    };
  }

  function getCompanionQueueContext(companion) {
    if (companion === 'dots' && dotsStore) {
      return {
        store: dotsStore,
        emit: emitDotsEvent,
        dispatch: dispatchDotsMessage,
        drainDelayMs: Math.max(0, Number(dotsDrainDelayMs) || 0),
        isBusy: (tid) => {
          const r = dotsStore.state.runs[tid];
          return Boolean(r && r.state !== 'done' && r.state !== 'error');
        },
        hasBlockingInteraction: () => false,
      };
    }
    if (companion === 'muse' && museStore) {
      return {
        store: museStore,
        emit: emitMuseEvent,
        dispatch: async (payload) => dispatchMuseMessage(payload),
        drainDelayMs: Math.max(0, Number(museDrainDelayMs) || 0),
        isBusy: (tid) => {
          const r = museStore.state.runs[tid];
          const blocking = museStore.getInteractions(tid, { onlyPending: true })
            .some((i) => i.blocking || i.kind === 'approval');
          return Boolean((r && r.status !== 'error') || blocking);
        },
        hasBlockingInteraction: (tid) => museStore.getInteractions(tid, { onlyPending: true })
          .some((i) => i.blocking || i.kind === 'approval'),
      };
    }
    if (companion === 'gemini' && geminiStore) {
      return {
        store: geminiStore,
        emit: emitGeminiEvent,
        dispatch: dispatchGeminiMessage,
        drainDelayMs: Math.max(0, Number(geminiDrainDelayMs) || 0),
        isBusy: (tid) => {
          const r = geminiStore.state.runs[tid];
          return Boolean(r && r.state !== 'done' && r.state !== 'error');
        },
        hasBlockingInteraction: () => false,
      };
    }
    return null;
  }

  // Share the native store's mid-turn append and MCP pending_steering.
  // The worker host owns delivery, so this must never ring another
  // doorbell or create a second independently pickable task.
  function steerCompanionTurn(companion, { threadId, turnId, taskId, directionId, text, attachments }) {
    const ctx = getCompanionQueueContext(companion);
    if (!ctx || !threadId?.startsWith('cweb_') || !turnId || !taskId || !directionId) return null;
    const { store } = ctx;
    const run = store.state.runs[threadId];
    const owner = store.findUserMessageByTaskId(taskId);
    if (!isOpenTurn(owner) || owner.thread_id !== threadId || owner.turn_id !== turnId
        || !acceptsSteering(run) || run.turn_id !== turnId || run.thread_id !== threadId) return null;
    const existing = store.findUserMessageByTaskId(directionId);
    if (existing) return existing.thread_id === threadId && existing.steered_into_turn_id === turnId
      && existing.turn_status === 'steered' ? { message: existing, run, duplicate: true } : null;
    if (ctx.hasBlockingInteraction(threadId) || run.approval_hint || run.approval_card
        || run.state === 'waiting_human' || run.status === 'waiting_input'
        || store.getInteractions(threadId, { onlyPending: true }).some(i =>
          (!i.turn_id || i.turn_id === turnId) && (i.blocking || i.kind === 'approval'))) return null;
    // The checks and store append are deliberately synchronous.
    const message = store.addUserMessage({ threadId, text, attachments, taskId: directionId, boundSteer: true });
    ctx.emit({ type: 'user_message', threadId, message, run });
    return { message, run };
  }

  async function drainHoldQueueNow(companion, threadId = 'main') {
    const ctx = getCompanionQueueContext(companion);
    if (!ctx) return;
    const tid = SAFE_THREAD_ID.test(String(threadId || '')) ? String(threadId) : 'main';
    const key = `${companion}:${tid}`;
    if (holdDrainingKeys.has(key) || ctx.isBusy(tid)) return;
    const { item, queue } = ctx.store.shiftHoldMessage(tid);
    if (!item) return;
    holdDrainingKeys.add(key);
    ctx.emit({ type: 'queue_updated', threadId: tid, queue, draining: true });
    try {
      await ctx.dispatch({ threadId: tid, text: item.text, attachments: item.attachments });
    } catch {
      const restored = ctx.store.unshiftHoldMessage(tid, item);
      ctx.emit({ type: 'queue_updated', threadId: tid, queue: restored });
    } finally {
      holdDrainingKeys.delete(key);
    }
  }

  function scheduleHoldDrain(companion, threadId = 'main') {
    const ctx = getCompanionQueueContext(companion);
    if (!ctx) return;
    const tid = SAFE_THREAD_ID.test(String(threadId || '')) ? String(threadId) : 'main';
    const key = `${companion}:${tid}`;
    if (holdDrainingKeys.has(key) || holdDrainTimers.has(key) || ctx.isBusy(tid)) return;
    if (!ctx.store.getHoldQueue(tid).length) return;
    const timer = setTimeout(() => {
      holdDrainTimers.delete(key);
      void drainHoldQueueNow(companion, tid);
    }, ctx.drainDelayMs);
    timer.unref?.();
    holdDrainTimers.set(key, timer);
  }

  async function handleCompanionQueueRoute(companion, u, upper, body = {}) {
    const ctx = getCompanionQueueContext(companion);
    if (!ctx) return { status: 503, ok: false, data: { ok: false, error: `${companion.toUpperCase()}_DISABLED` } };
    const rawTid = u.searchParams.get('thread_id') || body?.thread_id || 'main';
    const threadId = SAFE_THREAD_ID.test(String(rawTid)) ? String(rawTid) : 'main';

    if (upper === 'GET') {
      return { status: 200, ok: true, data: { ok: true, thread_id: threadId, queue: ctx.store.getHoldQueue(threadId) } };
    }

    if (upper === 'POST') {
      const action = String(body?.action || '').trim().toLowerCase();
      if (action === 'dispatch') {
        cancelHoldDrainTimer(companion, threadId);
        if (ctx.hasBlockingInteraction(threadId)) {
          return {
            status: 409,
            ok: false,
            data: { ok: false, error: 'BLOCKING_INTERACTION_PENDING', queue: ctx.store.getHoldQueue(threadId) },
          };
        }
        const targetId = String(body?.id || '').trim();
        let item = null;
        let queue = [];
        if (targetId) {
          const res = ctx.store.removeHoldMessage(threadId, targetId);
          item = res.removed[0] || null;
          queue = res.queue;
        } else {
          const res = ctx.store.shiftHoldMessage(threadId);
          item = res.item;
          queue = res.queue;
        }
        if (!item) {
          return {
            status: 404,
            ok: false,
            data: { ok: false, error: 'QUEUE_ITEM_NOT_FOUND', queue: ctx.store.getHoldQueue(threadId) },
          };
        }
        ctx.emit({ type: 'queue_updated', threadId, queue });
        try {
          const out = await ctx.dispatch({ threadId, text: item.text, attachments: item.attachments });
          return {
            status: 200,
            ok: true,
            data: {
              ok: true,
              dispatched: true,
              steered: Boolean(out.message?.queued_while_running),
              message: out.message,
              run: out.run,
              queue: ctx.store.getHoldQueue(threadId),
              ...(out.delivery ? { delivery: out.delivery } : {}),
              ...(out.ring ? { ring: out.ring } : {}),
            },
          };
        } catch (err) {
          const restored = ctx.store.unshiftHoldMessage(threadId, item);
          ctx.emit({ type: 'queue_updated', threadId, queue: restored });
          return {
            status: 502,
            ok: false,
            data: { ok: false, error: err?.message || 'DISPATCH_FAILED', queue: restored },
          };
        }
      }

      const text = String(body?.text || '').trim();
      const attachments = Array.isArray(body?.attachments) ? body.attachments : [];
      if (!text && !attachments.length) {
        return { status: 400, ok: false, data: { ok: false, error: '消息不能为空' } };
      }
      const { item, queue } = ctx.store.enqueueHoldMessage({
        threadId,
        text,
        attachments,
        id: body?.id || '',
      });
      ctx.emit({ type: 'queue_updated', threadId, queue });
      if (!ctx.isBusy(threadId)) {
        scheduleHoldDrain(companion, threadId);
      }
      return { status: 200, ok: true, data: { ok: true, item, queue } };
    }

    if (upper === 'DELETE') {
      const id = String(u.searchParams.get('id') || body?.id || '').trim();
      const { removed, queue } = ctx.store.removeHoldMessage(threadId, id);
      if (!queue.length) cancelHoldDrainTimer(companion, threadId);
      ctx.emit({ type: 'queue_updated', threadId, queue });
      return { status: 200, ok: true, data: { ok: true, removed, queue } };
    }

    return { status: 405, ok: false, data: { ok: false, error: 'METHOD_NOT_ALLOWED' } };
  }

  function rehydrateGeminiPendingWakeTimers() {
    if (!geminiStore || !geminiDoorbell) return;
    const now = Date.now();
    for (const t of geminiStore.state.threads || []) {
      const tid = t?.id || 'main';
      if (hasActiveWorkingGeminiTurn(tid)) continue;
      const target = findPendingGeminiWakeTarget(tid);
      if (!target) continue;
      const lane = getGeminiLane(tid);
      const cd = getGeminiCooldownState(now, lane);
      const targetMsg = target.messageId ? geminiStore.getMessageById(target.messageId) : null;
      const persistedStatus = targetMsg?.delivery?.status || '';
      const persistedWakeIso = targetMsg?.delivery?.scheduledWakeAt || '';
      const persistedWakeMs = persistedWakeIso ? Date.parse(persistedWakeIso) : 0;
      const hasPersistedCooldown = persistedStatus === 'cooldown_scheduled' || (Number.isFinite(persistedWakeMs) && persistedWakeMs > 0);
      if (!hasPersistedCooldown && emailDoorbellTransport && resolvedGeminiCooldownMs <= 0) continue;
      const dueMs = Math.max(
        cd.remainingMs > 0 ? cd.cooldownEndsAtMs : 0,
        Number.isFinite(persistedWakeMs) && persistedWakeMs > 0 ? persistedWakeMs : 0,
      );
      if (dueMs > now) {
        const wakeIso = new Date(dueMs).toISOString();
        const run = geminiStore.state.runs[tid];
        if (run && ['queued', 'dispatched'].includes(run.state) && !run.cooldown_wake_at) run.cooldown_wake_at = wakeIso;
        armGeminiCooldownWakeTimer(tid, dueMs - now);
      } else if (hasPersistedCooldown || (!emailDoorbellTransport && cd.remainingMs === 0 && persistedStatus === 'pending')) {
        armGeminiCooldownWakeTimer(tid, 50);
      } else if (!emailDoorbellTransport && persistedStatus === 'delivered') {
        scheduleGeminiPendingRetries(tid, { startStep: 0 });
      }
    }
  }

  let expiryTimer;
  async function init() {
    const review = geminiStore && config.requireAuth === true && config.cloudBrowserUrl && config.cloudBrowserAdminUrl
      && config.cloudBrowserAdminToken && config.accessProfile !== 'read' && createReviewSurface(config);
    await Promise.all([
      dotsStore?.init(),
      museStore?.init(),
      geminiStore?.init({ checkApproval: review ? target => review('gemini', target, null, { expand: false, inTurn: true }) : null }),
    ]);
    if (museStore && doorbell) {
      doorbell.hydrateLiveness(museStore.getLiveness());
    }
    for (const [store, emit] of [[dotsStore, emitDotsEvent], [museStore, emitMuseEvent], [geminiStore, emitGeminiEvent]]) {
      if (!store) continue;
      store.onTurnExpired = message => {
        const tid = message.thread_id;
        emit({ type: 'turn_expired', threadId: tid, message, reason: 'expired', run: store.state.runs[tid] || null });
      };
    }
    const stores = [dotsStore, museStore, geminiStore].filter(Boolean);
    if (stores.length) {
      expiryTimer = setInterval(() => {
        for (const store of stores) store.expireStaleWorking();
      }, 60_000);
      expiryTimer.unref?.();
    }
    rehydrateGeminiPendingWakeTimers();
    return hub;
  }

  async function close() {
    clearInterval(expiryTimer);
    for (const store of [dotsStore, museStore, geminiStore]) if (store) store.onTurnExpired = null;
    clearAllHoldDrainTimers();
    doorbell?.close();
    await Promise.all([
      dotsStore?.flush(),
      museStore?.flush(),
      geminiStore?.flush(),
    ]);
  }

  function deleteTopic(provider, store, tid) {
    const ok = store.deleteThread(tid);
    if (ok) {
      cancelHoldDrainTimer(provider, tid);
      pendingSteeringByKey.delete(provider + ':' + tid);
      if (provider === 'gemini') {
        cancelGeminiRetryTimer(tid);
        cancelGeminiCooldownWakeTimer(tid);
        cancelGeminiHotFallbackTimer(tid);
        cancelGeminiPostTurnWakeTimer(tid);
      }
      // A locked push DB must not prevent the store from saving a deletion.
      try { onThreadDeleted?.(provider, tid); }
      catch (err) { console.warn('[companions] notification cleanup failed', err.code || 'PUSH_CLEANUP_FAILED'); }
    }
    return ok;
  }

  // --- Direct In-Memory Adapter for Dots (used by src/dots-bridge.mjs) ---
  async function handleDotsInternal(rawPath, { method = 'GET', body = {} } = {}) {
    if (!dotsStore) return { status: 503, ok: false, data: { ok: false, error: 'DOTS_DISABLED' } };
    const u = new URL(rawPath, 'http://127.0.0.1');
    const pathname = u.pathname;
    const upper = String(method || 'GET').toUpperCase();

    if (pathname === '/v1/dots/status' && upper === 'GET') {
      return {
        status: 200,
        ok: true,
        data: {
          ok: true,
          profile: dotsStore.getProfile(),
          publicMcpUrl,
          subscriptions: mcp.summarizeDotsSubscriptions(),
          threads: dotsStore.listThreads(),
          queues: listPublicHoldQueues(dotsStore),
          pendingInteractions: listPublicPendingInteractions(dotsStore),
        },
      };
    }

    if (pathname === '/v1/dots/state' && upper === 'GET') {
      const threadId = SAFE_THREAD_ID.test(String(u.searchParams.get('thread_id') || ''))
        ? String(u.searchParams.get('thread_id'))
        : 'main';
      const thread = threadForRead(dotsStore, threadId);
      if (!thread) return { status: 404, ok: false, data: { ok: false, error: 'THREAD_NOT_FOUND' } };
      const clearedUnread = dotsStore.markThreadRead(thread.id);
      const threads = dotsStore.listThreads();
      if (clearedUnread) emitDotsEvent({ type: 'threads', threads });
      return {
        status: 200,
        ok: true,
        data: {
          ok: true,
          profile: dotsStore.getProfile(),
          publicMcpUrl,
          thread,
          threads,
          messages: dotsStore.getMessages(thread.id, Number(u.searchParams.get('limit')) || 120),
          activeRun: dotsStore.state.runs[thread.id] || null,
          queue: dotsStore.getHoldQueue(thread.id),
          interactions: dotsStore.getInteractions(thread.id),
          subscriptions: mcp.summarizeDotsSubscriptions(),
        },
      };
    }

    if (pathname === '/v1/dots/read' && upper === 'POST') {
      const threadId = SAFE_THREAD_ID.test(String(body?.thread_id || '')) ? String(body.thread_id) : 'main';
      const clearedUnread = dotsStore.markThreadRead(threadId);
      const threads = dotsStore.listThreads();
      if (clearedUnread) emitDotsEvent({ type: 'threads', threads });
      return { status: 200, ok: true, data: { ok: true, threads } };
    }

    if (pathname === '/v1/dots/threads' && upper === 'GET') {
      return { status: 200, ok: true, data: { ok: true, threads: dotsStore.listThreads() } };
    }

    if (pathname === '/v1/dots/threads' && upper === 'POST') {
      const thread = dotsStore.createThread(body?.title || '');
      const threads = dotsStore.listThreads();
      emitDotsEvent({ type: 'threads', threads });
      return { status: 200, ok: true, data: { ok: true, thread, threads } };
    }

    const threadMatch = /^\/v1\/dots\/threads\/([A-Za-z0-9_-]{1,80})$/.exec(pathname);
    if (threadMatch) {
      const tid = threadMatch[1];
      if (upper === 'PATCH') {
        const thread = dotsStore.renameThread(tid, body?.title || '');
        if (!thread) return { status: 404, ok: false, data: { ok: false, error: 'THREAD_NOT_FOUND' } };
        const threads = dotsStore.listThreads();
        emitDotsEvent({ type: 'threads', threads });
        return { status: 200, ok: true, data: { ok: true, thread, threads } };
      }
      if (upper === 'DELETE') {
        const ok = deleteTopic('dots', dotsStore, tid);
        if (!ok) return { status: 400, ok: false, data: { ok: false, error: 'CANNOT_DELETE_THREAD' } };
        await dotsStore.flush({ verify: true });
        const threads = dotsStore.listThreads();
        emitDotsEvent({ type: 'threads', threads });
        return { status: 200, ok: true, data: { ok: true, threads } };
      }
    }

    if (pathname === '/v1/dots/send' && upper === 'POST') {
      const text = String(body?.text || '').trim();
      const attachments = Array.isArray(body?.attachments) ? body.attachments : [];
      if (!text && !attachments.length) {
        return { status: 400, ok: false, data: { ok: false, error: '消息不能为空' } };
      }
      const threadId = SAFE_THREAD_ID.test(String(body?.thread_id || '')) ? String(body.thread_id) : 'main';
      const out = await dispatchDotsMessage({ threadId, text, attachments, replyTo: body?.reply_to || null });
      return { status: 200, ok: true, data: { ok: true, message: out.message, run: out.run, delivery: out.delivery } };
    }

    if (pathname === '/v1/dots/queue') {
      return handleCompanionQueueRoute('dots', u, upper, body);
    }

    if (pathname === '/v1/dots/resend' && upper === 'POST') {
      const msg = dotsStore.getMessageById(String(body?.message_id || ''));
      if (!msg || msg.role !== 'user') return { status: 404, ok: false, data: { ok: false, error: 'MESSAGE_NOT_FOUND' } };
      const thread = dotsStore.ensureThread(msg.thread_id);
      const delivery = await mcp.dispatchDotsEvent('message.created', thread.id, {
        thread_id: thread.id,
        thread_title: thread.title,
        message_id: msg.id,
        turn_id: msg.turn_id,
        text: msg.content,
        has_attachments: (msg.attachments || []).length > 0,
        attachment_count: (msg.attachments || []).length,
        created_at: msg.created_at,
      });
      const updated = dotsStore.updateMessageDelivery(msg.id, {
        status: delivery.status,
        deliveredCount: delivery.deliveredCount,
        failedCount: delivery.failedCount,
        eventId: delivery.eventId,
        lastError: delivery.lastError,
        deliveredAt: delivery.status === 'delivered' ? new Date().toISOString() : null,
      });
      emitDotsEvent({ type: 'message_updated', threadId: thread.id, message: updated, run: dotsStore.state.runs[thread.id] || null });
      return { status: 200, ok: true, data: { ok: true, message: updated, delivery } };
    }

    if (pathname === '/v1/dots/interact' && upper === 'POST') {
      const { item, response } = resolveOwnerAction(dotsStore, body);
      if (response) return response;
      emitDotsEvent({ type: 'interaction_resolved', threadId: item.thread_id, interaction: item, run: dotsStore.state.runs[item.thread_id] || null });
      const delivery = await mcp.dispatchDotsEvent('interaction.responded', item.thread_id, {
        thread_id: item.thread_id,
        interaction_id: item.id,
        turn_id: item.turn_id || '',
        action_id: item.resolution.action_id,
        label: item.resolution.label,
        note: item.resolution.note,
        responded_at: item.resolution.responded_at,
      });
      return { status: 200, ok: true, data: { ok: true, interaction: item, delivery } };
    }

    if (pathname === '/v1/dots/upload' && upper === 'POST') {
      return writeUploadedMedia(dotsStore.mediaDir, body);
    }

    if (pathname === '/v1/dots/maintenance' && upper === 'POST') {
      const dryRun = u.searchParams.get('dry_run') === '1';
      const result = await dotsStore.runMaintenance({ dryRun });
      return { status: 200, ok: true, data: result };
    }

    return { status: 404, ok: false, data: { ok: false, error: 'NOT_FOUND' } };
  }

  // --- Direct In-Memory Adapter for Muse (used by src/muse-jarvis.mjs) ---
  async function handleMuseInternal(rawPath, { method = 'GET', body = {} } = {}) {
    if (!museStore) return { status: 503, ok: false, data: { ok: false, error: 'MUSE_DISABLED' } };
    const u = new URL(rawPath, 'http://127.0.0.1');
    const pathname = u.pathname;
    const upper = String(method || 'GET').toUpperCase();

    if (pathname === '/v1/muse/status' && upper === 'GET') {
      return {
        status: 200,
        ok: true,
        data: {
          ok: true,
          profile: museStore.getProfile(),
          publicMcpUrl,
          doorbell: doorbell.getStatus(),
          usage: museStore.getUsage(),
          pendingCount: countPublicPending(museStore, 'muse'),
          threads: museStore.listThreads(),
          queues: listPublicHoldQueues(museStore),
          pendingInteractions: listPublicPendingInteractions(museStore),
        },
      };
    }

    if (pathname === '/v1/muse/usage' && upper === 'GET') {
      return {
        status: 200,
        ok: true,
        data: {
          ok: true,
          usage: museStore.getUsage(),
          doorbell: doorbell.getStatus(),
          profile: museStore.getProfile(),
        },
      };
    }

    if (pathname === '/v1/muse/state' && upper === 'GET') {
      const threadId = SAFE_THREAD_ID.test(String(u.searchParams.get('thread_id') || ''))
        ? String(u.searchParams.get('thread_id'))
        : 'main';
      const thread = threadForRead(museStore, threadId);
      if (!thread) return { status: 404, ok: false, data: { ok: false, error: 'THREAD_NOT_FOUND' } };
      const cleared = museStore.markThreadRead(thread.id);
      const threads = museStore.listThreads();
      if (cleared) emitMuseEvent({ type: 'threads', threads });
      return {
        status: 200,
        ok: true,
        data: {
          ok: true,
          profile: museStore.getProfile(),
          publicMcpUrl,
          doorbell: doorbell.getStatus(),
          usage: museStore.getUsage(),
          thread,
          threads,
          messages: museStore.getMessages(thread.id, Number(u.searchParams.get('limit')) || 120),
          activeRun: museStore.state.runs[thread.id] || null,
          queue: museStore.getHoldQueue(thread.id),
          interactions: museStore.getInteractions(thread.id),
        },
      };
    }

    if (pathname === '/v1/muse/read' && upper === 'POST') {
      const threadId = SAFE_THREAD_ID.test(String(body?.thread_id || '')) ? String(body.thread_id) : 'main';
      const cleared = museStore.markThreadRead(threadId);
      const threads = museStore.listThreads();
      if (cleared) emitMuseEvent({ type: 'threads', threads });
      return { status: 200, ok: true, data: { ok: true, threads } };
    }

    if (pathname === '/v1/muse/threads' && upper === 'GET') {
      return { status: 200, ok: true, data: { ok: true, threads: museStore.listThreads() } };
    }

    if (pathname === '/v1/muse/threads' && upper === 'POST') {
      const thread = museStore.createThread(body?.title || '');
      const threads = museStore.listThreads();
      emitMuseEvent({ type: 'threads', threads });
      return { status: 200, ok: true, data: { ok: true, thread, threads } };
    }

    const threadMatch = /^\/v1\/muse\/threads\/([A-Za-z0-9_-]{1,80})$/.exec(pathname);
    if (threadMatch) {
      const tid = threadMatch[1];
      if (upper === 'PATCH') {
        const thread = museStore.renameThread(tid, body?.title || '');
        if (!thread) return { status: 404, ok: false, data: { ok: false, error: 'THREAD_NOT_FOUND' } };
        const threads = museStore.listThreads();
        emitMuseEvent({ type: 'threads', threads });
        return { status: 200, ok: true, data: { ok: true, thread, threads } };
      }
      if (upper === 'DELETE') {
        const ok = deleteTopic('muse', museStore, tid);
        if (!ok) return { status: 400, ok: false, data: { ok: false, error: 'CANNOT_DELETE_THREAD' } };
        await museStore.flush({ verify: true });
        const threads = museStore.listThreads();
        emitMuseEvent({ type: 'threads', threads });
        return { status: 200, ok: true, data: { ok: true, threads } };
      }
    }

    if (pathname === '/v1/muse/queue') {
      return handleCompanionQueueRoute('muse', u, upper, body);
    }

    if (pathname === '/v1/muse/send' && upper === 'POST') {
      const text = String(body?.text || '').trim();
      const attachments = Array.isArray(body?.attachments) ? body.attachments : [];
      if (!text && !attachments.length) {
        return { status: 400, ok: false, data: { ok: false, error: '消息不能为空' } };
      }
      const threadId = SAFE_THREAD_ID.test(String(body?.thread_id || '')) ? String(body.thread_id) : 'main';
      const out = dispatchMuseMessage({
        threadId,
        text,
        attachments,
        replyTo: body?.reply_to || null,
        taskId: body?.task_id || '',
        origin: body?.origin || 'owner',
        sender: body?.sender || '',
      });
      return {
        status: 200,
        ok: true,
        data: { ok: true, message: out.message, run: out.run, ring: out.ring, deduplicated: out.deduplicated },
      };
    }

    if (pathname === '/v1/muse/resend' && upper === 'POST') {
      const messageId = String(body?.message_id || '');
      if (museStore.getMessageById(messageId)?.role !== 'user') {
        return { status: 404, ok: false, data: { ok: false, error: 'MESSAGE_NOT_FOUND' } };
      }
      const msg = museStore.requeueMessage(messageId);
      if (!msg) return { status: 409, ok: false, data: { ok: false, error: 'TURN_ALREADY_PICKED_UP' } };
      const ring = doorbell.ring();
      emitMuseEvent({ type: 'message_updated', threadId: msg.thread_id, message: msg, run: museStore.state.runs[msg.thread_id] || null });
      return { status: 200, ok: true, data: { ok: true, message: msg, ring } };
    }

    if (pathname === '/v1/muse/interact' && upper === 'POST') {
      const { item, response } = resolveOwnerAction(museStore, body);
      if (response) return response;
      const ring = doorbell.ring();
      emitMuseEvent({ type: 'interaction_resolved', threadId: item.thread_id, interaction: item, run: museStore.state.runs[item.thread_id] || null });
      return { status: 200, ok: true, data: { ok: true, interaction: item, ring } };
    }

    if (pathname === '/v1/muse/upload' && upper === 'POST') {
      return writeUploadedMedia(museStore.mediaDir, body);
    }

    if (pathname === '/v1/muse/maintenance' && upper === 'POST') {
      const dryRun = u.searchParams.get('dry_run') === '1';
      return { status: 200, ok: true, data: await museStore.runMaintenance({ dryRun }) };
    }

    return { status: 404, ok: false, data: { ok: false, error: 'NOT_FOUND' } };
  }

  // --- Direct In-Memory Adapter for Gemini (used by src/gemini-bridge.mjs) ---
  function geminiSidebarState() {
    return {
      profile: geminiStore.getProfile(),
      threads: geminiStore.listThreads(),
      doorbell: buildGeminiDoorbellStatus(),
      queues: listPublicHoldQueues(geminiStore),
      pendingInteractions: listPublicPendingInteractions(geminiStore),
    };
  }

  async function handleGeminiInternal(rawPath, { method = 'GET', body = {} } = {}) {
    if (!geminiStore) return { status: 503, ok: false, data: { ok: false, error: 'GEMINI_DISABLED' } };
    const u = new URL(rawPath, 'http://127.0.0.1');
    const pathname = u.pathname;
    const upper = String(method || 'GET').toUpperCase();

    if (pathname === '/v1/gemini/status' && upper === 'GET') {
      return {
        status: 200,
        ok: true,
        data: {
          ok: true,
          ...geminiSidebarState(),
          publicMcpUrl,
          pendingCount: countPublicPending(geminiStore, 'gemini'),
        },
      };
    }

    if (pathname === '/v1/gemini/state' && upper === 'GET') {
      const threadId = SAFE_THREAD_ID.test(String(u.searchParams.get('thread_id') || ''))
        ? String(u.searchParams.get('thread_id'))
        : 'main';
      const thread = threadForRead(geminiStore, threadId);
      if (!thread) return { status: 404, ok: false, data: { ok: false, error: 'THREAD_NOT_FOUND' } };
      const clearedUnread = geminiStore.markThreadRead(thread.id);
      const threads = geminiStore.listThreads();
      if (clearedUnread) emitGeminiEvent({ type: 'threads', threads });
      return {
        status: 200,
        ok: true,
        data: {
          ok: true,
          profile: geminiStore.getProfile(),
          publicMcpUrl,
          doorbell: buildGeminiDoorbellStatus(),
          thread,
          threads,
          messages: geminiStore.getMessages(thread.id, Number(u.searchParams.get('limit')) || 120),
          activeRun: geminiStore.state.runs[thread.id] || null,
          queue: geminiStore.getHoldQueue(thread.id),
          interactions: geminiStore.getInteractions(thread.id),
        },
      };
    }

    if (pathname === '/v1/gemini/read' && upper === 'POST') {
      const threadId = SAFE_THREAD_ID.test(String(body?.thread_id || '')) ? String(body.thread_id) : 'main';
      const clearedUnread = geminiStore.markThreadRead(threadId);
      const threads = geminiStore.listThreads();
      if (clearedUnread) emitGeminiEvent({ type: 'threads', threads });
      return { status: 200, ok: true, data: { ok: true, threads } };
    }

    if (pathname === '/v1/gemini/channels' && ['GET','POST'].includes(upper)) {
      try {
        if (upper === 'POST') {
          let route;
          if (body.action === 'create' || body.action === 'upgrade') {
            const threadId = body.action === 'upgrade' ? String(body.thread_id || '') : null;
            if (threadId === '') throw new Error('INVALID_THREAD');
            route = channels.add({ threadId, title: body.title });
          } else if (body.action === 'downgrade') {
            const threadId = String(body.thread_id || '');
            route = channels.downgrade(threadId);
            await geminiStore.flush({ verify: true });
            geminiChannelsChanged();
            return { status: 200, ok: true, data: { ok: true, channelId: route.id, threadId } };
          } else if (body.action === 'match') {
            route = await matchGeminiSchedule(body.channel_id);
          } else if (body.action === 'bind') {
            const tab = (await geminiTabs()).find(t => t.target === body.target);
            if (!tab) throw new Error('TAB_CHANGED');
            if (body.previousTarget !== undefined && body.previousTarget !== channels.byId.get(body.channel_id)?.target) {
              throw new Error('TAB_CHANGED');
            }
            channels.bind(body.channel_id, tab.path, { title: tab.title });
            route = channels.byId.get(body.channel_id);
          } else throw new Error('INVALID_ACTION');
          if (body.action !== 'match') {
            await geminiStore.flush({ verify: true });
            geminiChannelsChanged(body.action === 'bind' ? route.id : null);
          }
          return { status: 200, ok: true, data: { ok: true, channelId: route.id,
            ...(route.threadId ? { threadId: route.threadId } : {}) } };
        }
        const tabs = u.searchParams.has('tabs') ? (await geminiTabs()).map(({ title, target, path }) => ({
          title, target, claimed: Boolean(channels.ownerOf(path)),
        })) : null;
        const doorbell = buildGeminiDoorbellStatus();
        const threads = geminiStore.listThreads();
        const routes = [...channels.byId.values()].map(r => ({
          id: r.id, tag: r.tag, target: r.target, tabTitle: r.tabTitle || '', paused: !!r.paused,
          ...(r.threadId ? { threadId: r.threadId } : {}),
          title: threads.find(t => t.id === r.threadId)?.title,
        }));
        return { status: 200, ok: true, data: { ok: true, routes, doorbell, threads,
          ...(tabs ? { tabs } : {}),
        } };
      } catch (err) {
        const error = /^[A-Z_]+$/.test(err.message) ? err.message : 'INVALID_CHANNEL';
        return { status: 409, ok: false, data: { ok: false, error } };
      }
    }

    if (pathname === '/v1/gemini/threads' && upper === 'GET') {
      return { status: 200, ok: true, data: { ok: true, threads: geminiStore.listThreads() } };
    }

    if (pathname === '/v1/gemini/threads' && upper === 'POST') {
      const thread = geminiStore.createThread(body?.title || '');
      const threads = geminiStore.listThreads();
      emitGeminiEvent({ type: 'threads', threads });
      return { status: 200, ok: true, data: { ok: true, thread, threads } };
    }

    const threadMatch = /^\/v1\/gemini\/threads\/([A-Za-z0-9_-]{1,80})$/.exec(pathname);
    if (threadMatch) {
      const tid = threadMatch[1];
      if (upper === 'PATCH') {
        const thread = geminiStore.renameThread(tid, body?.title || '');
        if (!thread) return { status: 404, ok: false, data: { ok: false, error: 'THREAD_NOT_FOUND' } };
        const threads = geminiStore.listThreads();
        emitGeminiEvent({ type: 'threads', threads });
        return { status: 200, ok: true, data: { ok: true, thread, threads } };
      }
      if (upper === 'DELETE') {
        if (tid.startsWith('cweb_') || (channels.byThread.has(tid) && channels.busy(tid))) {
          return { status: 409, ok: false, data: { ok: false, error: 'CHANNEL_BUSY' } };
        }
        const oldLane = getGeminiLane(tid);
        const ok = deleteTopic('gemini', geminiStore, tid);
        if (ok && !channels.byId.has(oldLane)) {
          wakeGeminiStandbyWaiters(oldLane);
          clearTimeout(geminiLaneStates.get(oldLane)?.warmExpireTimer);
          geminiLaneStates.delete(oldLane);
          emitGeminiDoorbellStatus();
        }
        if (!ok) return { status: 400, ok: false, data: { ok: false, error: 'CANNOT_DELETE_THREAD' } };
        await geminiStore.flush({ verify: true });
        const threads = geminiStore.listThreads();
        emitGeminiEvent({ type: 'threads', threads });
        return { status: 200, ok: true, data: { ok: true, threads } };
      }
    }

    if (pathname === '/v1/gemini/queue') {
      return handleCompanionQueueRoute('gemini', u, upper, body);
    }

    if (pathname === '/v1/gemini/send' && upper === 'POST') {
      const text = String(body?.text || '').trim();
      const attachments = Array.isArray(body?.attachments) ? body.attachments : [];
      if (!text && !attachments.length) {
        return { status: 400, ok: false, data: { ok: false, error: '消息不能为空' } };
      }
      const threadId = SAFE_THREAD_ID.test(String(body?.thread_id || '')) ? String(body.thread_id) : 'main';
      const out = await dispatchGeminiMessage({
        threadId,
        text,
        attachments,
        replyTo: body?.reply_to || null,
        taskId: body?.task_id || '',
        origin: body?.origin || 'owner',
        sender: body?.sender || '',
      });
      return {
        status: 200,
        ok: true,
        data: { ok: true, message: out.message, run: out.run, delivery: out.delivery, deduplicated: out.deduplicated },
      };
    }

    if (pathname === '/v1/gemini/resend' && upper === 'POST') {
      const msg = geminiStore.requeueMessage(String(body?.message_id || ''));
      if (!msg) return { status: 404, ok: false, data: { ok: false, error: 'MESSAGE_NOT_FOUND' } };
      cancelGeminiRetryTimer(msg.thread_id);
      cancelGeminiCooldownWakeTimer(msg.thread_id);
      cancelGeminiHotFallbackTimer(msg.thread_id);
      const lane = getGeminiLane(msg.thread_id);
      if (isGeminiWarmOnline(Date.now(), lane)) {
        const now = new Date().toISOString();
        const updated = geminiStore.updateMessageDelivery(msg.id, {
          status: 'delivered', provider: 'hot_standby', providerLabel: 'MCP 热态直连',
          deliveredCount: 0, failedCount: 0, scheduledWakeAt: null, lastError: null, deliveredAt: now,
        });
        const woken = wakeGeminiStandbyWaiters(lane);
        emitGeminiEvent({ type: 'message_updated', threadId: msg.thread_id, message: updated, run: geminiStore.state.runs[msg.thread_id] || null });
        armGeminiHotHandoffFallback(msg.thread_id, msg.id);
        return {
          status: 200, ok: true,
          data: { ok: true, message: updated, delivery: { ok: true, status: 'delivered', provider: 'hot_standby', providerLabel: 'MCP 热态直连', wokenWaiters: woken, seq: msg.doorbell_seq, sentAt: now } },
        };
      }
      const ring = await geminiDoorbell.ring({ threadId: msg.thread_id, kind: 'resend', seq: msg.doorbell_seq });
      const cd = getGeminiCooldownState(Date.now(), lane);
      if (ring.ok && cd.remainingMs > 0) {
        const wakeIso = new Date(cd.cooldownEndsAtMs).toISOString();
        const updated = geminiStore.updateMessageDelivery(msg.id, {
          status: 'cooldown_scheduled', provider: ring.provider || null, providerLabel: ring.providerLabel || '',
          deliveredCount: 1, failedCount: 0, scheduledWakeAt: wakeIso, eventId: ring.id, lastError: null, deliveredAt: ring.sentAt,
          statusText: '已尝试唤醒，冷却结束后自动重试…',
          stepText: '已尝试发送唤醒邮件，若未接单将在冷却结束后重试',
        });
        armGeminiCooldownWakeTimer(msg.thread_id, cd.remainingMs);
        emitGeminiEvent({ type: 'message_updated', threadId: msg.thread_id, message: updated, run: geminiStore.state.runs[msg.thread_id] || null });
        emitGeminiDoorbellStatus();
        return {
          status: 200, ok: true,
          data: { ok: true, message: updated, delivery: { ...ring, status: 'cooldown_scheduled', scheduledWakeAt: wakeIso, cooldownRemainingMs: cd.remainingMs } },
        };
      }
      const updated = geminiStore.updateMessageDelivery(msg.id, {
        status: ring.status, provider: ring.provider || null, providerLabel: ring.providerLabel || '',
        deliveredCount: ring.ok ? 1 : 0, failedCount: ring.ok ? 0 : 1, scheduledWakeAt: null,
        eventId: ring.id, lastError: ring.error, deliveredAt: ring.ok ? ring.sentAt : null,
      });
      emitGeminiEvent({ type: 'message_updated', threadId: msg.thread_id, message: updated, run: geminiStore.state.runs[msg.thread_id] || null });
      if (ring.ok) scheduleGeminiPendingRetries(msg.thread_id, { startStep: 0 });
      return { status: 200, ok: true, data: { ok: true, message: updated, delivery: ring } };
    }

    if (pathname === '/v1/gemini/withdraw' && upper === 'POST') {
      const out = geminiStore.withdrawPendingMessage(String(body?.message_id || ''));
      if (!out.ok) {
        if (out.error === 'ALREADY_PICKED_UP') {
          return {
            status: 409,
            ok: false,
            data: { ok: false, error: 'Gemini 已接单处理，无法撤回', code: 'ALREADY_PICKED_UP' },
          };
        }
        return { status: 404, ok: false, data: { ok: false, error: 'MESSAGE_NOT_FOUND' } };
      }
      const msg = out.message;
      const tid = msg.thread_id;
      removeSteeringNote('gemini', tid, msg.id);
      if (!findPendingGeminiWakeTarget(tid)) {
        cancelGeminiRetryTimer(tid);
        cancelGeminiCooldownWakeTimer(tid);
        cancelGeminiHotFallbackTimer(tid);
        cancelGeminiPostTurnWakeTimer(tid);
      }
      const threads = geminiStore.listThreads();
      const activeRun = geminiStore.state.runs[tid] || null;
      emitGeminiEvent({
        type: 'message_withdrawn',
        threadId: tid,
        messageId: msg.id,
        turnId: msg.turn_id,
        run: activeRun,
        threads,
      });
      emitGeminiDoorbellStatus();
      if (!activeRun && geminiStore.getHoldQueue(tid).length > 0) {
        scheduleHoldDrain('gemini', tid);
      }
      return {
        status: 200,
        ok: true,
        data: {
          ok: true,
          withdrawn: msg,
          activeRun,
          threads,
          doorbell: buildGeminiDoorbellStatus(),
        },
      };
    }

    if (pathname === '/v1/gemini/interact' && upper === 'POST') {
      const { item, response } = resolveOwnerAction(geminiStore, body);
      if (response) return response;
      emitGeminiEvent({ type: 'interaction_resolved', threadId: item.thread_id, interaction: item, run: geminiStore.state.runs[item.thread_id] || null });
      const lane = getGeminiLane(item.thread_id);
      if (isGeminiWarmOnline(Date.now(), lane)) {
        const woken = wakeGeminiStandbyWaiters(lane);
        armGeminiHotHandoffFallback(item.thread_id);
        return {
          status: 200,
          ok: true,
          data: {
            ok: true,
            interaction: item,
            delivery: { ok: true, status: 'delivered', provider: 'hot_standby', providerLabel: 'MCP 热态直连', wokenWaiters: woken },
          },
        };
      }
      const delivery = await deliverOrScheduleGeminiEmailWake(item.thread_id, {
        kind: 'interaction',
      });
      return { status: 200, ok: true, data: { ok: true, interaction: item, delivery } };
    }

    if (pathname === '/v1/gemini/upload' && upper === 'POST') {
      return writeUploadedMedia(geminiStore.mediaDir, body);
    }

    if (pathname === '/v1/gemini/maintenance' && upper === 'POST') {
      const dryRun = u.searchParams.get('dry_run') === '1';
      return { status: 200, ok: true, data: await geminiStore.runMaintenance({ dryRun }) };
    }

    return { status: 404, ok: false, data: { ok: false, error: 'NOT_FOUND' } };
  }

  // --- Public OAuth 2.0 MCP & Blind Doorbell Routes ---
  async function handlePublicRequest(req, res, url) {
    if (!enabled) return false;
    const pathname = url.pathname;

    // 1. RFC 9728 Protected Resource Metadata
    if (pathname === '/.well-known/oauth-protected-resource/companions/mcp' && (req.method === 'GET' || req.method === 'HEAD')) {
      if (!resolvedOauth) {
        sendJson(res, 503, { error: 'oauth_unconfigured' });
        return true;
      }
      const meta = buildProtectedResourceMetadata(resolvedOauth, {
        defaultScope: 'companions',
        resourceName: 'Codex Web Companions MCP',
      });
      if (req.method === 'HEAD') {
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end();
        return true;
      }
      sendJson(res, 200, meta);
      return true;
    }

    // 2. Blind Long-Poll Doorbell (/companions/doorbell/:id + legacy /muse-mcp/doorbell/:id alias)
    const doorbellMatch = /^\/(?:companions|muse-mcp)\/doorbell\/([A-Za-z0-9_-]{16,128})$/.exec(pathname);
    if (doorbellMatch) {
      if (req.method !== 'GET') {
        sendJson(res, 405, { error: 'method_not_allowed' });
        return true;
      }
      if (!museStore || !doorbell || !doorbellId || !timingSafeEqualStr(doorbellMatch[1], doorbellId)) {
        sendJson(res, 404, { error: 'not_found' });
        return true;
      }
      const ac = new AbortController();
      req.on('close', () => ac.abort());
      const since = url.searchParams.get('since');
      const waitSec = url.searchParams.has('wait') ? Number(url.searchParams.get('wait')) : 25;
      const mode = String(url.searchParams.get('mode') || 'hook').trim().toLowerCase() === 'warm' ? 'warm' : 'hook';
      const result = await doorbell.poll({ since, waitSec, mode, signal: ac.signal });
      if (res.writableEnded || req.destroyed) return true;
      sendJson(res, 200, { seq: result.seq, changed: Boolean(result.changed) });
      return true;
    }

    // 2b. One-time 60s signed media download strictly for Gemini companion sandbox
    const geminiMediaMatch = /^\/companions\/gemini-media\/([A-Za-z0-9_-]{32,128})$/.exec(pathname);
    if (geminiMediaMatch) {
      if (req.method !== 'GET') {
        sendJson(res, 405, { error: 'method_not_allowed' });
        return true;
      }
      sweepExpiredGeminiMediaTokens();
      const token = geminiMediaMatch[1];
      const entry = geminiMediaTokens.get(token);
      geminiMediaTokens.delete(token); // Burn after read (one-time use)
      if (!entry || Date.now() > entry.expiresAt || !geminiStore) {
        sendJson(res, 404, { error: 'not_found' });
        return true;
      }
      const fullPath = resolveSafeMediaPath(geminiStore.mediaDir, entry.storedName);
      if (!fullPath) {
        sendJson(res, 404, { error: 'not_found' });
        return true;
      }
      try {
        const data = await fsp.readFile(fullPath);
        res.writeHead(200, {
          'Content-Type': entry.mime || 'application/octet-stream',
          'Content-Length': String(data.length),
          'Cache-Control': 'no-store, max-age=0',
          'X-Content-Type-Options': 'nosniff',
        });
        res.end(data);
      } catch {
        sendJson(res, 404, { error: 'not_found' });
      }
      return true;
    }

    // 3. Unified OAuth 2.0 MCP & MCP Events Endpoint (/companions/mcp)
    if (pathname === '/companions/mcp') {
      const origin = String(req.headers.origin || '').trim();
      if (origin && resolvedOauth?.public_url) {
        const allowedSelfOrigin = new URL(resolvedOauth.public_url).origin;
        if (origin !== allowedSelfOrigin && !ALLOWED_ORIGINS.has(origin)) {
          sendJson(res, 403, { error: 'origin_not_allowed' });
          return true;
        }
      }
      const auth = await verifyBearer(req.headers.authorization);
      if (!auth.ok) {
        const www = resolvedOauth ? { 'WWW-Authenticate': buildWwwAuthenticate(resolvedOauth, { defaultScope: 'companions' }) } : {};
        sendJson(res, 401, { error: 'unauthorized', reason: auth.reason }, www);
        return true;
      }
      if (req.method === 'GET') {
        res.writeHead(405, { Allow: 'POST, DELETE' });
        res.end();
        return true;
      }
      if (req.method === 'DELETE') {
        res.writeHead(204);
        res.end();
        return true;
      }
      if (req.method !== 'POST') {
        sendJson(res, 405, { error: 'method_not_allowed' });
        return true;
      }
      const payload = await readJsonBody(req);
      const sessionId = String(req.headers['mcp-session-id'] || `cmp-${crypto.randomBytes(6).toString('hex')}`);
      const sessionHeaders = { 'Mcp-Session-Id': sessionId };
      const callerHint = inferCallerHint({
        origin,
        userAgent: String(req.headers['user-agent'] || ''),
      });
      const ac = new AbortController();
      const onResAbort = () => { if (!res.writableEnded) ac.abort(); };
      res.on('close', onResAbort);
      const rpcCtx = { principal: auth.principal, sessionId, callerHint, signal: ac.signal };

      try {
        if (Array.isArray(payload)) {
          const responses = [];
          for (const item of payload) {
            const out = await mcp.handleJsonRpc(item, rpcCtx);
            if (out !== null) responses.push(out);
          }
          if (res.writableEnded || res.destroyed) return true;
          if (!responses.length) { res.writeHead(202, sessionHeaders); res.end(); return true; }
          sendJson(res, 200, responses, sessionHeaders);
          return true;
        }
        const out = await mcp.handleJsonRpc(payload, rpcCtx);
        const rpcMethod = payload?.method || 'unknown';
        const rpcTarget = payload?.params?.name || '';
        const rpcErrInfo = out?.error ? ` err=${out.error.code}:${out.error.data?.reason || out.error.message}` : ' ok';
        console.log(`[companions] MCP ${rpcMethod}${rpcTarget ? `(${rpcTarget})` : ''}${rpcErrInfo}`);
        if (res.writableEnded || res.destroyed) return true;
        if (out === null) { res.writeHead(202, sessionHeaders); res.end(); return true; }
        sendJson(res, 200, out, sessionHeaders);
        return true;
      } finally {
        res.off?.('close', onResAbort);
      }
    }

    return false;
  }

  // --- Authenticated Codex Web Settings Admin API (/api/companions/*) ---
  async function handleAdminApi(req, res, url, { json, requireAuth, requireOrigin }) {
    if (!requireAuth(req, res)) return true;
    if (req.method !== 'GET' && req.method !== 'HEAD' && !requireOrigin(req, res)) return true;

    if (url.pathname === '/api/companions/status' && req.method === 'GET') {
      const dotsSubs = mcp.summarizeDotsSubscriptions();
      const museDoorbell = doorbell ? doorbell.getStatus() : { online: false, activeWaiters: 0, lastPollAt: null };
      const museUsage = museStore ? museStore.getUsage() : null;
      const geminiStatus = buildGeminiDoorbellStatus();
      return json(res, 200, {
        ok: true,
        enabled,
        embedded: true,
        publicMcpUrl,
        cloudBrowserUrl,
        oauthConfigured: Boolean(resolvedOauth),
        dots: {
          enabled: dotsEnabled,
          online: dotsSubs.bound,
          profile: dotsStore ? dotsStore.getProfile() : null,
          subscriptions: dotsSubs,
          threadCount: dotsStore ? dotsStore.listThreads().length : 0,
          pendingInteractions: listPublicPendingInteractions(dotsStore).length,
        },
        muse: {
          enabled: museEnabled,
          online: Boolean(museDoorbell?.online),
          profile: museStore ? museStore.getProfile() : null,
          doorbell: museDoorbell,
          doorbellConfigured: Boolean(doorbellId),
          pendingCount: countPublicPending(museStore, 'muse'),
          usage: museUsage,
          threadCount: museStore ? museStore.listThreads().length : 0,
          pendingInteractions: listPublicPendingInteractions(museStore).length,
        },
        gemini: {
          enabled: geminiEnabled,
          online: geminiStatus.online,
          profile: geminiStore ? geminiStore.getProfile() : null,
          doorbell: geminiStatus,
          doorbellConfigured: Boolean(geminiStatus?.configured),
          pendingCount: countPublicPending(geminiStore, 'gemini'),
          threadCount: geminiStore ? geminiStore.listThreads().length : 0,
          pendingInteractions: listPublicPendingInteractions(geminiStore).length,
        },
      });
    }

    if (url.pathname === '/api/companions/dots/unbind' && req.method === 'POST') {
      if (!dotsStore) return json(res, 503, { ok: false, error: 'DOTS_DISABLED' });
      const payload = await readJsonBody(req).catch(() => null);
      if (payload?.confirm !== true || !payload.revision) {
        return json(res, 400, { ok: false, error: 'CONFIRM_DOTS_UNBIND' });
      }
      // A settings card can remain open while another device binds or renews.
      if (dotsStore.disconnecting || (dotsStore.state.subscriptions.length &&
          payload.revision !== dotsStore.subscriptionRevision())) {
        return json(res, 409, { ok: false, error: 'DOTS_BINDING_CHANGED' });
      }
      let removed = 0;
      if (dotsStore.state.subscriptions.length) {
        try {
          removed = await dotsStore.disconnectSubscriptions();
        } catch {
          return json(res, 500, { ok: false, error: 'DOTS_UNBIND_WRITE_FAILED' });
        }
      }
      const subscriptions = mcp.summarizeDotsSubscriptions();
      if (removed) emitDotsEvent({ type: 'subscription', subscriptions });
      return json(res, 200, { ok: true, removed, subscriptions });
    }

    if (url.pathname === '/api/companions/ring-doorbell' && req.method === 'POST') {
      if (!museStore || !doorbell) {
        return json(res, 503, { ok: false, error: 'MUSE_DISABLED' });
      }
      museStore.bumpDoorbellSeq();
      const ring = doorbell.ring();
      return json(res, 200, { ok: true, ring, doorbell: doorbell.getStatus() });
    }

    if (url.pathname === '/api/companions/ring-gemini-doorbell' && req.method === 'POST') {
      if (!geminiStore || !geminiDoorbell) {
        return json(res, 503, { ok: false, error: 'GEMINI_DISABLED' });
      }
      const payload = await readJsonBody(req).catch(() => ({}));
      const rawTid = String(payload?.thread_id || 'main').trim();
      const route = payload.channel_id ? channels.byId.get(payload.channel_id) : null;
      const tid = route?.threadId || (route?.id === 'scheduled' && !payload.thread_id ? 'shared' : rawTid);
      if (!SAFE_THREAD_ID.test(tid) || (payload.channel_id && (!route || route.paused ||
          getGeminiLane(tid) !== route.id || (route.threadId && payload.thread_id && tid !== rawTid)))) return json(res, 400, { ok: false, error: 'INVALID_CHANNEL' });
      const seq = geminiStore.bumpDoorbellSeq();
      const ring = await geminiDoorbell.ring({ threadId: tid, kind: 'ping', seq });
      return json(res, ring.ok ? 200 : 502, { ok: ring.ok, ring, doorbell: buildGeminiDoorbellStatus(), ...(ring.error ? { error: ring.error } : {}) });
    }

    return json(res, 404, { ok: false, error: 'NOT_FOUND' });
  }

  function cancelTurn(companion, store, emit, args) {
    const msg = cancelCompanionTurn(store, { ...args, provider: companion });
    if (!msg) return false;
    const tid = msg.thread_id;
    removeSteeringNote(companion, tid, msg.id);
    if (!store.state.runs[tid]) {
      cancelHoldDrainTimer(companion, tid);
      if (companion === 'gemini') {
        cancelGeminiRetryTimer(tid);
        cancelGeminiCooldownWakeTimer(tid);
        cancelGeminiHotFallbackTimer(tid);
        cancelGeminiPostTurnWakeTimer(tid);
      }
    }
    emit({ type: 'turn_stopped', threadId: tid, message: msg, reason: msg.turn_status, run: store.state.runs[tid] || null });
    return true;
  }

  const hub = {
    enabled,
    steerCompanionTurn,
    reviewHistory, unattendedReview,
    publicMcpUrl,
    dotsStore,
    museStore,
    geminiStore,
    doorbell,
    geminiDoorbell,
    mcp,
    init,
    close,
    handlePublicRequest,
    handleAdminApi,
    dots: dotsEnabled
      ? {
          enabled: true,
          publicMcpUrl,
          request: handleDotsInternal,
          signalNativeApproval(run) {
            const tid = run.thread_id;
            if (!tid?.startsWith('cweb_') || dotsStore.state.runs[tid]?.turn_id !== run.turn_id) return;
            emitDotsEvent({ type: 'native_approval', threadId: tid, run });
          },
          readMedia: (fname) => readSafeMediaFile(dotsStore.mediaDir, fname),
          cancelTurn: args => cancelTurn('dots', dotsStore, emitDotsEvent, args),
          isOnline() {
            const subscriptions = mcp.summarizeDotsSubscriptions();
            return { enabled: true, online: subscriptions.bound, activeCount: subscriptions.activeCount, subscriptions };
          },
          getScheduleMeta() {
            const subscriptions = mcp.summarizeDotsSubscriptions();
            const profile = dotsStore.getProfile();
            const msgSubs = (subscriptions.items || []).filter((s) => s.name === 'message.created');
            const primarySub = msgSubs[0] || subscriptions.items?.[0] || null;
            const threads = dotsStore.listThreads().map((t) => {
              const run = dotsStore.state.runs[t.id] || null;
              const busy = Boolean(run && ['working', 'thinking', 'dispatched'].includes(run.state));
              return {
                id: `dots:${t.id}`,
                rawId: t.id,
                title: t.title || (t.id === 'main' ? 'Dot' : t.id),
                updatedAt: t.updatedAt || null,
                messageCount: Number(t.messageCount || 0),
                unreadCount: Number(t.unreadCount || 0),
                busy,
                runState: run?.state || null,
                runTurnId: run?.turn_id || null,
                runStatusText: run?.status_text || '',
                runUpdatedAt: run?.updated_at || null,
              };
            });
            return {
              enabled: true,
              companion: 'dots',
              model: 'dots/openai-dot',
              profile: {
                name: profile?.name || 'Dots',
                subtitle: profile?.subtitle || '',
              },
              online: msgSubs.length > 0,
              activeSubscriptions: msgSubs.length,
              totalSubscriptions: subscriptions.activeCount,
              refreshBefore: primarySub?.refreshBefore || null,
              lastDeliveredAt: primarySub?.lastDeliveredAt || null,
              lastStatus: primarySub?.lastStatus ?? null,
              failureCount: Number(primarySub?.failureCount || 0),
              threads,
            };
          },
          listThreads() {
            return dotsStore.listThreads();
          },
          deleteThread(threadId) {
            const cleanId = SAFE_THREAD_ID.test(String(threadId || '')) ? String(threadId) : '';
            if (!cleanId || cleanId === 'main') return false;
            return deleteTopic('dots', dotsStore, cleanId);
          },
          getThreadState(threadId = 'main') {
            const cleanId = SAFE_THREAD_ID.test(String(threadId || '')) ? String(threadId) : 'main';
            return {
              thread: dotsStore.state.threads.find((t) => t.id === cleanId) || null,
              activeRun: dotsStore.state.runs[cleanId] || null,
            };
          },
          getTurnStatus({ threadId = '', turnId = '', taskId = '' } = {}) {
            return dotsStore.getTaskSnapshot({ turnId, taskId, threadId });
          },
          sendScheduled({ threadId = 'main', title = '', text = '', attachments = [], taskId = '' } = {}) {
            const cleanId = SAFE_THREAD_ID.test(String(threadId || '')) ? String(threadId) : 'main';
            return dispatchDotsMessage({ threadId: cleanId, title, text, attachments, taskId });
          },
          subscribe(fn) {
            const unsub = onDotsEvent(fn);
            try {
              fn({
                type: 'connected',
                profile: dotsStore.getProfile(),
                subscriptions: mcp.summarizeDotsSubscriptions(),
                threads: dotsStore.listThreads(),
                runs: dotsStore.state.runs,
                queues: dotsStore.getAllHoldQueues(),
                pendingInteractions: listPublicPendingInteractions(dotsStore),
              });
            } catch {}
            return unsub;
          },
        }
      : null,
    muse: museEnabled
      ? {
          enabled: true,
          publicMcpUrl,
          request: handleMuseInternal,
          signalNativeApproval(run) {
            const tid = run.thread_id;
            if (!tid?.startsWith('cweb_') || museStore.state.runs[tid]?.turn_id !== run.turn_id) return;
            emitMuseEvent({ type: 'native_approval', threadId: tid, run });
          },
          readMedia: (fname) => readSafeMediaFile(museStore.mediaDir, fname),
          cancelTurn: args => cancelTurn('muse', museStore, emitMuseEvent, args),
          isOnline() {
            const db = doorbell ? doorbell.getStatus() : { online: false, activeWaiters: 0, lastPollAt: null };
            return { enabled: true, online: Boolean(db?.online), doorbell: db };
          },
          getScheduleMeta() {
            const db = doorbell ? doorbell.getStatus() : { online: false, activeWaiters: 0, lastPollAt: null };
            const profile = museStore.getProfile();
            // Older profiles carry the upstream assistant's nickname. Only
            // normalize the catalog label, leaving the stored profile intact.
            const name = String(profile?.name || '').trim();
            const useBrand = !name || /^(?:Muse|J\.A\.R\.V\.I\.S(?: \(Muse\))?)$/i.test(name);
            const usage = museStore.getUsage();
            const threads = museStore.listThreads().map((t) => {
              const run = museStore.state.runs[t.id] || null;
              const blocking = museStore.getInteractions(t.id, { onlyPending: true })
                .some((i) => i.blocking || i.kind === 'approval');
              const busy = Boolean((run && run.status !== 'error') || blocking);
              return {
                id: `muse:${t.id}`,
                rawId: t.id,
                title: t.title || (t.id === 'main' ? '主对话' : t.id),
                updatedAt: t.updatedAt || null,
                messageCount: Number(t.messageCount || 0),
                unreadCount: Number(t.unreadCount || 0),
                busy,
                runState: run?.status || null,
                runTurnId: run?.turn_id || null,
                runStatusText: run?.phase || '',
                runUpdatedAt: run?.updated_at || null,
              };
            });
            return {
              enabled: true,
              companion: 'muse',
              model: 'muse/meta-muse',
              profile: {
                name: useBrand ? 'Muse (Meta)' : name,
                subtitle: profile?.subtitle || 'Meta Muse 官方合规通道',
              },
              online: Boolean(db?.online),
              doorbellConfigured: Boolean(doorbellId),
              activeWaiters: Number(db?.activeWaiters || 0),
              lastPollAt: db?.lastPollAt || null,
              usage: usage ? {
                planName: usage.plan_name || '',
                weeklyRemainingPercent: usage.weekly_remaining_percent ?? null,
                weeklyUsedPercent: usage.weekly_used_percent ?? null,
                weeklyResetsAt: usage.weekly_resets_at || null,
                additionalTokensLeft: usage.additional_tokens_left || null,
                measuredAt: usage.measured_at || null,
              } : null,
              threads,
            };
          },
          listThreads() {
            return museStore.listThreads();
          },
          deleteThread(threadId) {
            const cleanId = SAFE_THREAD_ID.test(String(threadId || '')) ? String(threadId) : '';
            if (!cleanId || cleanId === 'main') return false;
            return deleteTopic('muse', museStore, cleanId);
          },
          getThreadState(threadId = 'main') {
            const cleanId = SAFE_THREAD_ID.test(String(threadId || '')) ? String(threadId) : 'main';
            const blockingInteraction = museStore.getInteractions(cleanId, { onlyPending: true })
              .some((i) => i.blocking || i.kind === 'approval');
            return {
              thread: museStore.state.threads.find((t) => t.id === cleanId) || null,
              activeRun: museStore.state.runs[cleanId] || null,
              blockingInteraction,
            };
          },
          getTurnStatus({ threadId = '', turnId = '', taskId = '' } = {}) {
            return museStore.getTaskSnapshot({ turnId, taskId, threadId });
          },
          sendScheduled({ threadId = 'main', title = '', text = '', attachments = [], taskId = '' } = {}) {
            const cleanId = SAFE_THREAD_ID.test(String(threadId || '')) ? String(threadId) : 'main';
            return dispatchMuseMessage({ threadId: cleanId, title, text, attachments, taskId, origin: 'owner' });
          },
          subscribe(fn) {
            const unsub = onMuseEvent(fn);
            try {
              fn({
                type: 'connected',
                profile: museStore.getProfile(),
                doorbell: doorbell.getStatus(),
                usage: museStore.getUsage(),
                threads: museStore.listThreads(),
                runs: museStore.state.runs,
                queues: museStore.getAllHoldQueues(),
                pendingInteractions: listPublicPendingInteractions(museStore),
              });
            } catch {}
            return unsub;
          },
        }
      : null,
    gemini: geminiEnabled
      ? {
          enabled: true,
          publicMcpUrl,
          request: handleGeminiInternal,
          reviewPath(target) {
            if (target) return [...channels.byId.values()].find(r => r.target === target && !r.paused)?.path || '';
            return channels.byId.size === 1 ? (channels.byId.get('scheduled')?.path || '') : '';
          },
          learnReviewPath(run, card) {
            if (!channels.learn(run, card)) return false;
            geminiChannelsChanged(channels.forThread(run.thread_id).id);
            return true;
          },
          matchReviewPath(run, allowed) {
            return matchGeminiSchedule(channels.forThread(run.thread_id).id, allowed);
          },
          signalWebEnd(threadId, turnId, target) {
            const run = geminiStore.state.runs[threadId];
            if (!threadId.startsWith('cweb_') || !turnId || run?.turn_id !== turnId ||
                !['working', 'thinking'].includes(run.state) || run.approval_hint) return;
            emitGeminiEvent({ type: 'web_ended', threadId, turnId, target });
          },
          signalNativeApproval(run) {
            const tid = run.thread_id;
            if (!tid?.startsWith('cweb_') || geminiStore.state.runs[tid]?.turn_id !== run.turn_id) return;
            emitGeminiEvent({ type: 'native_approval', threadId: tid, run });
          },
          readMedia: (fname) => readSafeMediaFile(geminiStore.mediaDir, fname),
          cancelTurn: args => cancelTurn('gemini', geminiStore, emitGeminiEvent, args),
          isOnline(tid) {
            const st = buildGeminiDoorbellStatus();
            const lane = st.lanes?.[getGeminiLane(tid)];
            return { enabled: true, online: tid ? Boolean(st?.configured && lane && lane.connected && !lane.lastError) : st.online, doorbell: st };
          },
          getScheduleMeta() {
            const st = buildGeminiDoorbellStatus();
            const profile = geminiStore.getProfile();
            const threads = geminiStore.listThreads().map((t) => {
              const run = geminiStore.state.runs[t.id] || null;
              const busy = Boolean(run && ['queued', 'dispatched', 'working', 'thinking', 'waiting_human'].includes(run.state));
              return {
                id: `gemini:${t.id}`,
                channelId: t.channelId,
                channel: st.lanes[t.channelId],
                rawId: t.id,
                title: t.title || (t.id === 'main' ? 'Gemini' : t.id),
                updatedAt: t.updatedAt || null,
                messageCount: Number(t.messageCount || 0),
                unreadCount: Number(t.unreadCount || 0),
                busy,
                runState: run?.state || null,
                runTurnId: run?.turn_id || null,
                runStatusText: run?.status_text || '',
                runUpdatedAt: run?.updated_at || null,
              };
            });
            return {
              enabled: true,
              companion: 'gemini',
              model: 'gemini/google-gemini',
              profile: {
                name: profile?.name || 'Gemini',
                subtitle: profile?.subtitle || 'Google Gemini 网页版通道',
              },
              online: st.online,
              doorbellConfigured: Boolean(st?.configured),
              providerLabel: st?.providerLabel || st?.provider || '',
              lastSentAt: st?.lastSentAt || null,
              lastPullAt: st?.lastPullAt || null,
              lastError: st?.lastError || null,
              failCount: Number(st?.failCount || 0),
              threads,
            };
          },
          listThreads() {
            return geminiStore.listThreads();
          },
          deleteThread(threadId) {
            const cleanId = SAFE_THREAD_ID.test(String(threadId || '')) ? String(threadId) : '';
            if (!cleanId || cleanId === 'main') return false;
            return deleteTopic('gemini', geminiStore, cleanId);
          },
          getThreadState(threadId = 'main') {
            const cleanId = SAFE_THREAD_ID.test(String(threadId || '')) ? String(threadId) : 'main';
            return {
              thread: geminiStore.state.threads.find((t) => t.id === cleanId) || null,
              activeRun: geminiStore.state.runs[cleanId] || null,
            };
          },
          getTurnStatus({ threadId = '', turnId = '', taskId = '' } = {}) {
            return geminiStore.getTaskSnapshot({ turnId, taskId, threadId });
          },
          sendScheduled({ threadId = 'main', title = '', text = '', attachments = [], taskId = '' } = {}) {
            const cleanId = SAFE_THREAD_ID.test(String(threadId || '')) ? String(threadId) : 'main';
            return dispatchGeminiMessage({ threadId: cleanId, title, text, attachments, taskId, origin: 'owner' });
          },
          getSidebarState: geminiSidebarState,
          subscribe(fn) {
            const unsub = onGeminiEvent(fn);
            try {
              fn({
                type: 'connected',
                ...geminiSidebarState(),
                runs: geminiStore.state.runs,
              });
            } catch {}
            return unsub;
          },
        }
      : null,
  };

  return hub;
}
