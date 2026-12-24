import { recordDecision, visibleAndParked } from './companions/turn-state.mjs';
import { approvalDelay, approvalTurn, markApproval, notifyOwnerWait } from './companions/approval.mjs';
import { createGeminiCardProbe } from './companions/gemini-approval.mjs';
const isInternalBridgeThread = (tid) => /^cweb_/i.test(String(tid || '').trim());
function stripInternalBridgeMap(obj) {
  if (!obj || typeof obj !== 'object') return {};
  const out = {};
  for (const [k, v] of Object.entries(obj)) {
    if (!isInternalBridgeThread(k)) out[k] = v;
  }
  return out;
}
// Opt-in HTTP/SSE/media/push bridge for Google Gemini Web App Companion.
// Disabled cleanly when companionsHub.gemini is disabled.

import {
  MAX_COMPANION_UPLOAD_BYTES,
  NATIVE_APPROVAL_CONFIRM_MS,
  isNativeApprovalHintConfirmed,
  isNativeApprovalHintText,
  readCompanionUploadPayload,
} from './companions/constants.mjs';
import { createGeminiUsageService } from './gemini-usage.mjs';

const SAFE_THREAD_ID = /^[A-Za-z0-9_-]{1,80}$/;
const SAFE_MEDIA_NAME = /^[A-Za-z0-9._-]{1,160}$/;

function decorateGeminiRun(run, {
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

function decorateGeminiRunsMap(runs, opts = {}) {
  const out = {};
  if (!runs || typeof runs !== 'object') return out;
  for (const [tid, run] of Object.entries(runs)) {
    if (run && typeof run === 'object') out[tid] = decorateGeminiRun(run, opts);
  }
  return out;
}

export function createGeminiBridgeHandler({
  config,
  json,
  readJson,
  requireAuth,
  requireOrigin,
  secureHeaders,
  pushService = null,
  onEvent = null,
  companionsHub = null,
  approvalConfirmDelayMs = NATIVE_APPROVAL_CONFIRM_MS,
  speculativeApprovalHints = false,
  cardProbe = createGeminiCardProbe(config),
  reviewRelayActive = () => false,
  canManageChannels = () => config.accessProfile !== 'read',
  cardPollMs = 5000,
  staleResyncMs = 45_000,
  stuckGeneratingResyncMs = 120_000,
  resyncCooldownMs = 90_000,
  maxResyncsPerSilence = 3,
  now = Date.now,
}) {
  const localGemini = companionsHub?.gemini?.enabled ? companionsHub.gemini : null;
  const label = String(config.geminiLabel || 'Gemini').trim() || 'Gemini';
  const cloudBrowserUrl = String(config.cloudBrowserUrl || '').trim();
  const enabled = Boolean(localGemini);
  const usageService = createGeminiUsageService({ config });

  let latestSnapshot = {
    profile: { name: label, subtitle: 'Google Gemini 网页版通道', handle: 'gemini.google.com', statusNote: '' },
    doorbell: { configured: false, online: false, to: null, seq: 0, sentCount: 0, pullCount: 0 },
    threads: [],
    runs: {},
    queues: {},
    pendingInteractions: [],
  };
  const notifiedIds = new Set();
  const approvalConfirmTimers = new Map();
  const fallbackTimers = new Map();
  const confirmDelayMs = Math.max(0, Number(approvalConfirmDelayMs) || 0);
  let localUnsub = null;
  let stopped = false;
  let cardTimer = null;
  let probing = false;

  // Personal snapshots intentionally omit internal tasks. They still
  // participate in attribution, including overlapping turns in one thread.
  const taskRuns = new Map();
  const cards = new Map();
  const observedOwners = new Map();
  const lastGenerating = new Map();
  const resyncState = new Map();
  const lastResyncByTarget = new Map();
  // Do not let a lingering footer mask later MCP progress for that turn.
  const reportedWebEnds = new Set();
  let cursor = 0;
  const identity = r => JSON.stringify([r.thread_id, r.turn_id]);
  const initialCard = companionsHub?.geminiStore?.pendingCard;
  const pendingCard = run => cards.has(identity(run)) || !!initialCard?.(run);
  function withCard(run) {
    const card = run && cards.get(identity(run));
    if (!card || ['error', 'done'].includes(run.state)) return run;
    return { ...run, approval_hint: true, approval_confirmed: true, approval_card: card.id,
      approval_target: card.target, approval_episode: card.id };
  }
  function cardCandidates() {
    const state = companionsHub?.geminiStore?.state;
    const all = state ? visibleAndParked(state) : [...Object.values(latestSnapshot.runs), ...taskRuns.values()];
    const active = all.filter(r => r?.turn_id && ['working', 'thinking', 'waiting_human'].includes(r.state));
    const valid = new Set(active.map(identity));
    for (const id of cards.keys()) if (!valid.has(id)) cards.delete(id);
    for (const id of reportedWebEnds) if (!valid.has(id)) reportedWebEnds.delete(id);
    for (const id of lastGenerating.keys()) if (!valid.has(id)) lastGenerating.delete(id);
    for (const id of resyncState.keys()) if (!valid.has(id)) resyncState.delete(id);
    return active.filter(run => {
      const tid = run.thread_id;
      if ((state?.runs || latestSnapshot.runs)[tid]?.turn_id !== run.turn_id && !isInternalBridgeThread(tid)) return false;
      if ((state?.interactions || latestSnapshot.pendingInteractions).some(item => item.thread_id === tid &&
          (!item.turn_id || item.turn_id === run.turn_id) && (!item.status || item.status === 'pending'))) return false;
      if (companionsHub?.geminiStore?.channels?.scoped) {
        return run.approval_target && active.every(r => r === run || r.approval_target !== run.approval_target);
      }
      // Parallel owners sharing a browser tab cannot be told apart by time.
      return active.length === 1 || (run.approval_target &&
        active.every(r => r === run || (r.approval_target && r.approval_target !== run.approval_target)));
    });
  }

  function scheduleCardCheck() {
    if (!cardProbe || stopped || cardTimer || probing || !cardCandidates().length) return;
    cardTimer = setTimeout(checkCard, cardPollMs);
    cardTimer.unref?.();
  }

  async function checkCard() {
    cardTimer = null;
    const candidates = cardCandidates();
    const run = candidates[cursor++ % candidates.length];
    if (stopped || !run) return;
    probing = true;
    try {
      const tid = run.thread_id;
      const key = identity(run);
      const prev = cards.get(key);
      const target = run.approval_target || prev?.target || '';
      const internalTask = isInternalBridgeThread(tid);
      const displayed = () => internalTask ? taskRuns.get(tid) : latestSnapshot.runs[tid];
      const displayBefore = displayed();
      const updatedBefore = displayBefore?.updated_at;
      const observeEnd = !reportedWebEnds.has(key) && !prev && !run.approval_hint
        && !displayBefore?.approval_hint && !displayBefore?.web_ended
        && ['working', 'thinking'].includes(run.state) && displayBefore?.turn_id === run.turn_id;
      const probeStarted = now();
      const card = await cardProbe(target, observeEnd ? run.turn_id : '');
      if (stopped || !card || !cardCandidates().includes(run) || (target && card.target !== target)) return;
      // The disabled state can arrive after its owner finished. Retire that
      // identifier without attributing a decision to the new turn.
      const previousOwner = card.id && observedOwners.get(card.id);
      if (previousOwner && previousOwner !== key && card.pending === false && !cards.has(previousOwner)) {
        observedOwners.delete(card.id);
      }
      if (typeof card.generating === 'boolean') lastGenerating.set(key, card.generating);
      // A finished web run is not an MCP reply. Display the discrepancy
      // only for this exact observation. Never release the queue, change
      // progress, infer approval or write a result from the browser.
      if (observeEnd && card.web_ended && !card.pending && !card.any_pending &&
          displayed() === displayBefore && displayBefore.updated_at === updatedBefore && !displayBefore.approval_hint) {
        reportedWebEnds.add(key);
        // The website link should open the observed tab, even if another
        // Gemini tab appears later. This is a navigation hint only.
        if (internalTask) {
          // Never put a worker conversation into the personal snapshot.
          localGemini?.signalWebEnd?.(tid, run.turn_id, card.target);
          return;
        }
        const advisory = { ...displayBefore, web_ended: true, approval_target: card.target };
        latestSnapshot.runs = { ...latestSnapshot.runs, [tid]: advisory };
        emitEvent({ type: 'status', threadId: tid, run: advisory });
        return;
      }
      // Recover from a detached/frozen Gemini SPA stream (e.g., after a
      // colliding scheduled run fails while the backend run keeps going and
      // pops an approval card). Only reload when no human viewer is attached.
      if (!card.pending && !card.any_pending && !card.web_ended && !prev && !run.approval_hint
          && !displayBefore?.approval_hint && !displayBefore?.web_ended
          && ['working', 'thinking'].includes(run.state)) {
        const gen = typeof card.generating === 'boolean' ? card.generating : lastGenerating.get(key);
        const threshold = gen === false ? staleResyncMs : gen === true ? stuckGeneratingResyncMs : Infinity;
        const activityIso = run.progress?.last_progress_at || run.updated_at || run.started_at || '';
        const activityMs = Date.parse(activityIso);
        const ts = now();
        const silentMs = Number.isFinite(activityMs) ? Math.max(0, ts - activityMs) : 0;
        const stamp = String(run.progress?.stamp || activityIso || '');
        const rs = resyncState.get(key);
        const count = rs?.stamp === stamp ? rs.count : 0;
        const lastTargetResyncAt = lastResyncByTarget.get(target);
        const cooledDown = (!rs || ts - rs.lastAt >= resyncCooldownMs)
          && (!lastTargetResyncAt || ts - lastTargetResyncAt >= resyncCooldownMs);
        if (silentMs >= threshold && count < maxResyncsPerSilence && cooledDown) {
          const resync = await cardProbe(target, '', { resync: true });
          if (!stopped) {
            const doneAt = now();
            resyncState.set(key, { stamp, count: resync?.resynced ? count + 1 : count, lastAt: doneAt });
            if (resync?.resynced) {
              lastResyncByTarget.set(target, doneAt);
              lastGenerating.delete(key);
            }
          }
          return;
        }
      }
      if (!card.id) {
        if (prev && !card.any_pending) {
          clearTimeout(fallbackTimers.get(key));
          fallbackTimers.delete(key);
          cards.delete(key);
          const display = isInternalBridgeThread(tid) ? run : latestSnapshot.runs[tid];
          if (!isInternalBridgeThread(tid) && display?.turn_id === run.turn_id && display.approval_card === prev.id) {
            const next = { ...display, approval_hint: false, approval_confirmed: false,
              approval_card: '', approval_episode: '' };
            latestSnapshot.runs = { ...latestSnapshot.runs, [tid]: next };
            emitEvent({ type: 'status', threadId: tid, run: next });
          }
        }
        return;
      }
      if (previousOwner && previousOwner !== key) return;
      const sameCard = prev?.id === card.id;
      if (!card.pending && !sameCard) return;
      if (card.pending) {
        observedOwners.set(card.id, key);
        if (observedOwners.size > 256) observedOwners.delete(observedOwners.keys().next().value);
        cards.set(key, card);
      } else {
        clearTimeout(fallbackTimers.get(key));
        fallbackTimers.delete(key);
        cards.delete(key);
        observedOwners.delete(card.id);
        const store = companionsHub?.geminiStore;
        if (store?.state) {
          recordDecision(store.state, run, new Date().toISOString());
          void store.save();
        }
      }
      const internal = isInternalBridgeThread(tid);
      const display = internal ? run : latestSnapshot.runs[tid];
      if (display?.turn_id !== run.turn_id) return;
      if (card.pending && sameCard && (internal || display.approval_card === card.id)) return;
      const next = { ...display, approval_hint: card.pending, approval_confirmed: card.pending,
        approval_card: card.pending ? card.id : '', approval_target: card.target,
        approval_episode: card.pending ? card.id : '' };
      if (internal) {
        // Continue tracking decisions for pickup recovery, but never race
        // the active review relay with the independent card-index probe.
        if (!reviewRelayActive()) localGemini?.signalNativeApproval?.(next);
        return;
      }
      clearApprovalConfirmTimer(tid);
      delete next.web_ended;
      latestSnapshot.runs = { ...latestSnapshot.runs, [tid]: next };
      emitEvent({ type: 'status', threadId: tid, run: next });
      const alreadyNotifiedByHint = display.approval_confirmed && !display.approval_card;
      if (card.pending && !sameCard && !alreadyNotifiedByHint) {
        if (companionsHub?.unattendedReview?.()) {
          // The index probe can arrive before the full relay. Let the
          // relay attempt the card first. Keep a fallback for a frozen
          // browser or an index the full reader could not attribute.
          clearTimeout(fallbackTimers.get(key));
          const checkFallback = () => {
            fallbackTimers.delete(key);
            if (stopped || cards.get(key)?.id !== card.id || !cardCandidates().some(r => identity(r) === key)) return;
            const status = companionsHub.reviewHistory?.read('gemini', run);
            // A successful earlier action on this same turn cannot silence
            // a later card only the index reader could see.
            const at = Date.parse(status?.updated_at);
            if (status?.needs_owner || (status?.state === 'closed' && at >= probeStarted)) return;
            if (['sending', 'retrying', 'submitted'].includes(status?.state)) {
              const remaining = Math.max(1000, confirmDelayMs) - (now() - at);
              if (remaining > 0) {
                const retry = setTimeout(checkFallback, remaining);
                retry.unref?.();
                fallbackTimers.set(key, retry);
                return;
              }
            }
            notifyApproval(tid, next);
          };
          const timer = setTimeout(checkFallback, confirmDelayMs);
          timer.unref?.();
          fallbackTimers.set(key, timer);
        } else notifyApproval(tid, next);
      }
    } catch {
      // An asleep/unavailable browser is unknown, never evidence of a decision.
    } finally {
      probing = false;
      scheduleCardCheck();
    }
  }

  function notifyApproval(tid, run) {
    if (!run.approval_card && companionsHub?.unattendedReview?.() && companionsHub.reviewHistory?.handledHint('gemini', run)) return;
    const key = approvalTurn('gemini', run);
    if (!rememberNotified(key.slice(0, key.lastIndexOf(':')))) return;
    const baseName = latestSnapshot.profile?.name || label;
    const lastStep = String(run.steps?.at(-1)?.text || '');
    const extra = !run.approval_card && lastStep && lastStep !== run.status_text ? '（' + lastStep.slice(0, 30) + '）' : '';
    sendPushNotification({
      threadId: tid,
      turnRef: key,
      title: baseName + (run.approval_card ? ' · 已检测到授权卡，请查看 OWeb 会话' : ' · 可能需要授权，请查看 OWeb 会话' + extra),
    });
  }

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
    if (!decoratedRun?.approval_hint || decoratedRun.approval_card) return;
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
      notifyApproval(tid, confirmedRun);
    };
    if (confirmDelayMs === 0 || decoratedRun.approval_confirmed) {
      confirmNow();
      return;
    }
    const timer = setTimeout(confirmNow, approvalDelay(decoratedRun, confirmDelayMs));
    timer.unref?.();
    approvalConfirmTimers.set(tid, timer);
  }

  // Reapply the live overlay on HTTP reloads and thread list updates without
  // writing browser-derived state into the conversation log.
  function projectRun(run) {
    if (!run) return run;
    const live = latestSnapshot.runs[run.thread_id];
    if (!live || live.turn_id !== run.turn_id || live.updated_at !== run.updated_at || live.state !== run.state) return run;
    return run.approval_target && !live.approval_target ? { ...live, approval_target: run.approval_target } : live;
  }
  function project(data) {
    if (!data || typeof data !== 'object' || Array.isArray(data)) return data;
    return { ...data,
      ...(data.activeRun ? { activeRun: projectRun(data.activeRun) } : {}),
      ...(data.run ? { run: projectRun(data.run) } : {}),
      ...(Array.isArray(data.threads) ? { threads: data.threads.map(t => t.activeRun ? { ...t, activeRun: projectRun(t.activeRun) } : t) } : {}),
    };
  }

  // Config and SSE reconnects must use the same live runs as /status. Keep
  // the approval overlay only on the matching turn, never on an idle topic.
  function sidebarSnapshot() {
    if (!localGemini?.getSidebarState) return project(latestSnapshot);
    const current = project(localGemini.getSidebarState());
    const runs = Object.fromEntries(current.threads.filter(t => t.activeRun).map(t => [t.id, t.activeRun]));
    return { ...current, runs };
  }

  function emitEvent(ev) {
    scheduleCardCheck();
    if (typeof onEvent !== 'function' || !ev) return;
    try { onEvent(project(ev)); } catch {}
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
    const pushThread = `gemini:${tid}`;
    try {
      pushService.watch('', pushThread, title, 'gemini');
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
    const next = withCard(decorateGeminiRun(incoming, { confirmDelayMs, speculativeApprovalHints }));
    latestSnapshot.runs[tid] = next;
    notifyOwnerWait('gemini', next, latestSnapshot.pendingInteractions, pushService, rememberNotified);
    if (next.approval_hint) scheduleApprovalConfirm(tid, next);
    return next;
  }

  function handleUpstreamEvent(ev) {
    if (!ev || typeof ev !== 'object') return;
    if (ev.type === 'native_approval') return;
    if (ev.type === 'connected') {
      taskRuns.clear();
      for (const [id, run] of Object.entries(ev.runs || {})) if (isInternalBridgeThread(id)) taskRuns.set(id, run);
      clearApprovalConfirmTimer();
      const runs = decorateGeminiRunsMap(stripInternalBridgeMap(ev.runs), { confirmDelayMs, speculativeApprovalHints });
      latestSnapshot = {
        profile: ev.profile || latestSnapshot.profile,
        doorbell: ev.doorbell || latestSnapshot.doorbell,
        threads: Array.isArray(ev.threads) ? ev.threads.filter((t) => !isInternalBridgeThread(t?.id)) : (latestSnapshot.threads || []),
        runs,
        queues: stripInternalBridgeMap(ev.queues),
        pendingInteractions: Array.isArray(ev.pendingInteractions) ? ev.pendingInteractions.filter((it) => !isInternalBridgeThread(it?.thread_id || it?.threadId)) : [],
      };
      for (const [tid, run] of Object.entries(runs)) {
        notifyOwnerWait('gemini', run, latestSnapshot.pendingInteractions, pushService, rememberNotified);
        if (run.approval_hint && !run.approval_confirmed) {
          scheduleApprovalConfirm(tid, run);
        }
      }
      emitEvent({ type: 'snapshot', snapshot: project(latestSnapshot) });
      return;
    }
    const evTid = ev.threadId || ev.thread_id || ev.run?.thread_id || ev.message?.thread_id || ev.interaction?.thread_id || '';
    if (isInternalBridgeThread(evTid)) {
      const run = ev.activeRun !== undefined ? ev.activeRun : ev.run;
      if (run) taskRuns.set(evTid, { ...run });
      else if (ev.type === 'reply_chunk' && taskRuns.has(evTid)) taskRuns.set(evTid, { ...taskRuns.get(evTid) });
      else if (run === null || ev.final || ['turn_stopped', 'turn_expired'].includes(ev.type)) taskRuns.delete(evTid);
      scheduleCardCheck();
      return;
    }
    if (Array.isArray(ev.threads)) ev = { ...ev, threads: ev.threads.filter(t => !isInternalBridgeThread(t.id)) };
    if (ev.type === 'turn_stopped' || ev.type === 'turn_expired' || ev.type === 'message_withdrawn') {
      const closedId = ev.type === 'message_withdrawn' ? ev.turnId : ev.message?.turn_id;
      const run = adoptRun(evTid, ev.run, closedId);
      latestSnapshot.pendingInteractions = latestSnapshot.pendingInteractions.filter(i =>
        i.thread_id !== evTid || i.turn_id !== closedId);
      if (Array.isArray(ev.threads)) latestSnapshot.threads = ev.threads;
      if (ev.type === 'message_withdrawn') {
        emitEvent({ ...ev, run });
        return;
      }
      emitEvent({ type: ev.type, thread_id: evTid, turn_id: ev.message?.turn_id, reason: ev.reason, run });
      return;
    }
    let outboundEv = ev;
    if (ev.type === 'doorbell' && ev.doorbell) {
      latestSnapshot.doorbell = ev.doorbell;
    } else if (ev.type === 'profile' && ev.profile) {
      latestSnapshot.profile = ev.profile;
    } else if (ev.type === 'threads' && Array.isArray(ev.threads)) {
      latestSnapshot.threads = ev.threads;
      const visible = new Set(ev.threads.map(t => t.id));
      for (const [tid, run] of Object.entries(latestSnapshot.runs)) {
        if (!visible.has(tid)) adoptRun(tid, null, run.turn_id);
      }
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
      const decoratedRun = withCard(decorateGeminiRun(ev.run, {
        approvalConfirmed: confirmDelayMs === 0 ? undefined : false,
        confirmDelayMs,
        speculativeApprovalHints,
      }));
      markApproval(decoratedRun, latestSnapshot.runs[tid], 'gemini');
      outboundEv = { ...ev, run: decoratedRun };
      if (ev.activeRun === null) delete latestSnapshot.runs[tid];
      else latestSnapshot.runs = { ...(latestSnapshot.runs || {}), [tid]: decoratedRun };
      emitEvent(outboundEv);
      if (ev.activeRun !== null) notifyOwnerWait('gemini', decoratedRun, latestSnapshot.pendingInteractions, pushService, rememberNotified);
      if (decoratedRun.approval_hint) {
        scheduleApprovalConfirm(tid, decoratedRun);
      }
      return;
    } else if ((ev.type === 'reply_chunk' || (ev.type === 'reply' && !ev.final)) && ev.message) {
      const tid = String(ev.message.thread_id || 'main');
      const prev = latestSnapshot.runs?.[tid];
      if (prev?.turn_id === ev.message.turn_id) {
        clearApprovalConfirmTimer(tid);
        if (prev.approval_hint || prev.web_ended || ev.run?.turn_id === ev.message.turn_id) {
          const target = ev.run?.approval_target || prev.approval_target || '';
          const run = withCard({ progress: ev.message.progress, thread_id: tid, turn_id: prev.turn_id, state: 'working',
            status_text: '已收到回复草稿', started_at: prev.started_at, updated_at: ev.message.updated_at,
            steps: prev.steps || [], approval_hint: false, approval_confirmed: false,
            ...(target ? { approval_target: target } : {}) });
          latestSnapshot.runs = { ...latestSnapshot.runs, [tid]: run };
          emitEvent({ type: 'status', threadId: tid, run, stream: { kind: 'status', text: run.status_text } });
        }
      }
    } else if ((ev.type === 'user_message' || ev.type === 'message_updated') && ev.message) {
      const tid = String(ev.message.thread_id || 'main');
      if (ev.run) {
        const decoratedRun = withCard(decorateGeminiRun(ev.run, { approvalConfirmed: false, confirmDelayMs, speculativeApprovalHints }));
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

  async function proxyJson(req, res, upstreamPath, { method = req.method, body = undefined } = {}) {
    if (!localGemini) {
      return json(res, 503, { ok: false, error: 'GEMINI_DISABLED' });
    }
    try {
      const result = await localGemini.request(upstreamPath, { method, body });
      return json(res, result.status, project(result.data));
    } catch (err) {
      return json(res, 500, { ok: false, error: 'GEMINI_INTERNAL_ERROR', message: err?.message || 'Gemini handler failed' });
    }
  }

  async function handler(req, res, url) {
    const pathname = url.pathname;
    if (pathname === '/api/gemini/config' && req.method === 'GET') {
      if (!requireAuth(req, res)) return true;
      return json(res, 200, {
        enabled,
        embedded: Boolean(localGemini),
        label,
        cloudBrowserUrl,
        ...(localGemini?.publicMcpUrl ? { publicMcpUrl: localGemini.publicMcpUrl } : {}),
        snapshot: enabled ? sidebarSnapshot() : null,
      });
    }
    if (!enabled) {
      if (!requireAuth(req, res)) return true;
      return json(res, 503, { ok: false, error: 'GEMINI_DISABLED' });
    }
    if (!requireAuth(req, res)) return true;
    if (req.method !== 'GET' && req.method !== 'HEAD' && !requireOrigin(req, res)) return true;

    if (pathname === '/api/gemini/status' && req.method === 'GET') {
      return proxyJson(req, res, '/v1/gemini/status');
    }
    if (pathname === '/api/gemini/usage' && req.method === 'GET') {
      const snap = await usageService.getCachedStatus();
      return json(res, 200, snap);
    }
    if (pathname === '/api/gemini/usage/refresh' && req.method === 'POST') {
      const refreshed = await usageService.refreshLive();
      return json(res, 200, refreshed);
    }
    if (pathname === '/api/gemini/usage/open' && req.method === 'POST') {
      const opened = await usageService.openUsagePage();
      return json(res, opened.ok ? 200 : 502, opened);
    }
    if (pathname === '/api/gemini/state' && req.method === 'GET') {
      const tid = SAFE_THREAD_ID.test(String(url.searchParams.get('thread_id') || ''))
        ? String(url.searchParams.get('thread_id'))
        : 'main';
      const limit = Math.max(1, Math.min(300, Number(url.searchParams.get('limit')) || 120));
      return proxyJson(req, res, `/v1/gemini/state?thread_id=${encodeURIComponent(tid)}&limit=${limit}`);
    }
    if (pathname === '/api/gemini/channels' && ['GET','POST'].includes(req.method)) {
      if (!canManageChannels()) return json(res, 403, { ok: false, error: 'READ_ONLY' });
      const body = req.method === 'POST' ? await readJson(req) : undefined;
      return proxyJson(req, res, '/v1/gemini/channels' + (url.searchParams.has('tabs') ? '?tabs' : ''), { body });
    }
    if (pathname === '/api/gemini/threads' && req.method === 'GET') {
      return proxyJson(req, res, '/v1/gemini/threads');
    }
    if (pathname === '/api/gemini/threads' && req.method === 'POST') {
      const body = await readJson(req);
      return proxyJson(req, res, '/v1/gemini/threads', { method: 'POST', body });
    }
    const threadMatch = /^\/api\/gemini\/threads\/([A-Za-z0-9_-]{1,80})$/.exec(pathname);
    if (threadMatch && (req.method === 'PATCH' || req.method === 'DELETE')) {
      const body = req.method === 'PATCH' ? await readJson(req) : undefined;
      return proxyJson(req, res, `/v1/gemini/threads/${encodeURIComponent(threadMatch[1])}`, { method: req.method, body });
    }
    if (pathname === '/api/gemini/stop' && req.method === 'POST') {
      const body = await readJson(req);
      const threadId = String(body.thread_id || '');
      const turnId = String(body.turn_id || '');
      if (!SAFE_THREAD_ID.test(threadId) || isInternalBridgeThread(threadId) || !turnId) {
        return json(res, 400, { ok: false, error: 'TURN_ID_REQUIRED' });
      }
      const stopped = localGemini?.cancelTurn?.({ threadId, turnId, reason: 'interrupted' }) === true;
      return json(res, stopped ? 200 : 409, { ok: stopped, stopped, thread_id: threadId, turn_id: turnId });
    }
    if (pathname === '/api/gemini/send' && req.method === 'POST') {
      const body = await readJson(req);
      return proxyJson(req, res, '/v1/gemini/send', { method: 'POST', body });
    }
    if (pathname === '/api/gemini/queue') {
      if (req.method === 'GET') {
        const tid = SAFE_THREAD_ID.test(String(url.searchParams.get('thread_id') || ''))
          ? String(url.searchParams.get('thread_id'))
          : 'main';
        return proxyJson(req, res, `/v1/gemini/queue?thread_id=${encodeURIComponent(tid)}`);
      }
      if (req.method === 'POST') {
        const body = await readJson(req);
        return proxyJson(req, res, '/v1/gemini/queue', { method: 'POST', body });
      }
      if (req.method === 'DELETE') {
        const tid = SAFE_THREAD_ID.test(String(url.searchParams.get('thread_id') || ''))
          ? String(url.searchParams.get('thread_id'))
          : 'main';
        const id = String(url.searchParams.get('id') || '').trim();
        const qs = `thread_id=${encodeURIComponent(tid)}${id ? `&id=${encodeURIComponent(id)}` : ''}`;
        return proxyJson(req, res, `/v1/gemini/queue?${qs}`, { method: 'DELETE' });
      }
      return json(res, 405, { ok: false, error: 'METHOD_NOT_ALLOWED' });
    }
    if (pathname === '/api/gemini/resend' && req.method === 'POST') {
      const body = await readJson(req);
      return proxyJson(req, res, '/v1/gemini/resend', { method: 'POST', body });
    }
    if (pathname === '/api/gemini/withdraw' && req.method === 'POST') {
      const body = await readJson(req);
      return proxyJson(req, res, '/v1/gemini/withdraw', { method: 'POST', body });
    }
    if (pathname === '/api/gemini/interact' && req.method === 'POST') {
      const body = await readJson(req);
      return proxyJson(req, res, '/v1/gemini/interact', { method: 'POST', body });
    }
    if (pathname === '/api/gemini/read' && req.method === 'POST') {
      const body = await readJson(req);
      return proxyJson(req, res, '/v1/gemini/read', { method: 'POST', body });
    }
    if (pathname === '/api/gemini/upload' && req.method === 'POST') {
      let payload;
      try {
        payload = await readCompanionUploadPayload(req, readJson);
      } catch (err) {
        if (err?.status === 413) {
          return json(res, 413, { ok: false, error: 'FILE_TOO_LARGE', max_bytes: MAX_COMPANION_UPLOAD_BYTES });
        }
        throw err;
      }
      return proxyJson(req, res, '/v1/gemini/upload', { method: 'POST', body: payload.body });
    }
    const mediaMatch = /^\/api\/gemini\/media\/([A-Za-z0-9._-]{1,160})$/.exec(pathname);
    if (mediaMatch && req.method === 'GET') {
      const name = mediaMatch[1];
      if (!SAFE_MEDIA_NAME.test(name)) return json(res, 400, { ok: false, error: 'BAD_MEDIA_NAME' });
      const media = await localGemini.readMedia(name);
      if (!media.ok) return json(res, media.status || 404, { ok: false, error: media.error || 'MEDIA_NOT_FOUND' });
      res.writeHead(200, {
        ...(typeof secureHeaders === 'function' ? secureHeaders() : {}),
        'Content-Type': media.contentType,
        'Cache-Control': 'private, max-age=3600',
      });
      res.end(media.buffer);
      return true;
    }
    return json(res, 404, { ok: false, error: 'NOT_FOUND' });
  }

  handler.enabled = enabled;
  handler.getSnapshot = () => (enabled ? sidebarSnapshot() : null);
  handler.getCachedUsage = async () => (enabled ? await usageService.getCachedStatus() : null);
  handler.startEventRelay = () => {
    if (!enabled || !localGemini || localUnsub) return;
    stopped = false;
    if (companionsHub?.geminiStore) companionsHub.geminiStore.pendingCard = pendingCard;
    localUnsub = localGemini.subscribe(handleUpstreamEvent);
  };
  handler.stopEventRelay = () => {
    stopped = true;
    for (const timer of fallbackTimers.values()) clearTimeout(timer);
    fallbackTimers.clear();
    if (companionsHub?.geminiStore?.pendingCard === pendingCard) delete companionsHub.geminiStore.pendingCard;
    cards.clear();
    reportedWebEnds.clear();
    lastGenerating.clear();
    resyncState.clear();
    lastResyncByTarget.clear();
    taskRuns.clear();
    clearTimeout(cardTimer);
    cardTimer = null;
    clearApprovalConfirmTimer();
    if (localUnsub) {
      try { localUnsub(); } catch {}
      localUnsub = null;
    }
  };
  handler.runMaintenance = async ({ dryRun = false } = {}) => {
    if (!enabled || !localGemini) return null;
    const qs = dryRun ? '?dry_run=1' : '';
    const res = await localGemini.request(`/v1/gemini/maintenance${qs}`, { method: 'POST' }).catch(() => null);
    return res?.ok ? res.data : null;
  };

  handler._handleUpstreamEvent = handleUpstreamEvent;

  return handler;
}
