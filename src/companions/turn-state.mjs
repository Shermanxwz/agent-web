import { observeProgress, statusSignal } from './progress.mjs';

// One visible run per thread, one identity per turn. A second pickup or
// delayed status can overlap the visible run. Preserve the displaced run so
// its approval, timestamps and steps survive the next reply and a restart.
const key = (thread, turn) => JSON.stringify([thread, turn]);
const ms = iso => typeof iso === 'number' ? iso : Date.parse(iso || '') || 0;
const current = (s, tid, id) => s.runs[tid]?.turn_id === id;
const owner = (s, tid, id) => s.messages.find(m => m.role === 'user' && m.thread_id === tid && m.turn_id === id);
export const isOpenTurn = m => ['pending', 'working', 'awaiting_reply'].includes(m?.turn_status);
export const isFinalReply = m => m.role === 'assistant' && !m.proactive && !m.streaming && m.final !== false
  && !['interrupted', 'timed_out', 'expired', 'failed'].includes(m.turn_status);

// A provider may have a visible placeholder that is already finished or
// waiting for a subscription. Only the live states can receive directions.
export function acceptsSteering(run) {
  return Boolean(run && (['waiting_hook', 'running', 'waiting_input'].includes(run.status)
    || ['queued', 'dispatched', 'working', 'thinking', 'waiting_human'].includes(run.state)));
}

export function appendSteering(run, msg) {
  msg.queued_while_running = true;
  if (run.turn_id) msg.steered_into_turn_id = run.turn_id;
  run.steps = [...(run.steps || []).slice(-19), { text: '收到排队 / 中途转向指令，将在下一进度点同步', at: msg.created_at }];
  run.updated_at = msg.created_at;
}

export function turnRun(s, tid, id) {
  return current(s, tid, id) ? s.runs[tid] : s.parkedRuns?.[key(tid, id)] || null;
}

export function visibleAndParked(s) {
  return [...Object.values(s.runs || {}), ...Object.values(s.parkedRuns || {})];
}

export function saveTurnRun(s, run) {
  const { thread_id: tid, turn_id: id } = run;
  const old = s.runs[tid];
  if (old && old.turn_id !== id) {
    const a = owner(s, tid, old.turn_id);
    const b = owner(s, tid, id);
    if (a && isOpenTurn(a)) {
      // Do not replace a newer active turn with a stale status or a draft.
      if (!b || s.messages.indexOf(b) < s.messages.indexOf(a)) {
        if (b) (s.parkedRuns ||= {})[key(tid, id)] = run;
        return;
      }
      (s.parkedRuns ||= {})[key(tid, old.turn_id)] = old;
    }
  }
  if (s.parkedRuns) delete s.parkedRuns[key(tid, id)];
  s.runs[tid] = run;
}

function restoredRun(s, provider, msg) {
  const { thread_id: tid, turn_id: id } = msg;
  const pending = msg.turn_status === 'pending';
  const waiting = s.interactions.some(i => i.thread_id === tid && i.turn_id === id && i.status === 'pending');
  const text = waiting ? '等待你确认' : pending ? '等待接单' : '已接单，等待后续进度';
  const at = msg.picked_up_at || msg.created_at;
  const fields = provider === 'muse'
    ? { status: waiting ? 'waiting_input' : pending ? 'waiting_hook' : 'running', phase: text }
    : { state: waiting ? 'waiting_human' : pending ? (msg.delivery?.status === 'delivered' ? 'dispatched' : 'queued') : 'working',
        status_text: text };
  return { thread_id: tid, turn_id: id, ...fields, started_at: msg.created_at, updated_at: at, steps: [],
    ...(msg.progress ? { progress: msg.progress } : {}) };
}

export function promoteTurn(s, provider, tid) {
  if (s.runs[tid]) return;
  const remaining = s.messages.filter(m => m.role === 'user' && m.thread_id === tid &&
    ['working', 'pending'].includes(m.turn_status) && !['failed', 'no_subscription'].includes(m.delivery?.status));
  const next = remaining.find(m => m.turn_status === 'working') || remaining[0];
  if (!next) return;
  const run = turnRun(s, tid, next.turn_id) || restoredRun(s, provider, next);
  saveTurnRun(s, run);
}

export function releaseTurn(s, provider, tid, id) {
  if (s.parkedRuns) delete s.parkedRuns[key(tid, id)];
  if (current(s, tid, id)) delete s.runs[tid];
  promoteTurn(s, provider, tid);
}

// Maintenance must never erase the only run while leaving its message
// running. Classify all expired siblings before promoting another turn.
export function sweepStaleRuns(store, provider, { now, staleRunMs, dryRun }) {
  const s = store.state;
  const expired = [];
  const removed = new Set();
  let count = 0;
  for (const run of visibleAndParked(s)) {
    if (!run) continue;
    const { thread_id: tid, turn_id: id } = run;
    const last = ms(run.updated_at || run.started_at);
    if (last && now - last <= staleRunMs) continue;
    if (store.pendingCard?.(run) || s.interactions.some(i => i.status === 'pending'
        && i.thread_id === tid && i.turn_id === id)) continue;
    count++;
    if (dryRun) continue;
    const msg = owner(s, tid, id);
    if (isOpenTurn(msg)) {
      expireMessage(s, msg, now);
      expired.push(msg);
    }
    if (s.parkedRuns) delete s.parkedRuns[key(tid, id)];
    if (current(s, tid, id)) delete s.runs[tid];
    removed.add(tid);
  }
  for (const tid of removed) promoteTurn(s, provider, tid);
  for (const msg of expired) store.onTurnExpired?.(msg);
  return count;
}

function expireMessage(s, msg, nowMs) {
  msg.turn_status = 'expired';
  observeProgress(msg, 'expired', new Date(nowMs).toISOString());
  closeDraft(s, msg.thread_id, msg.turn_id, 'expired');
}

function closeDraft(s, tid, id, status) {
  let changed = false;
  for (const msg of s.messages) {
    if (msg.role !== 'assistant' || msg.thread_id !== tid || msg.turn_id !== id || isFinalReply(msg) || msg.proactive) continue;
    if (msg.turn_status !== status || msg.final !== false || msg.streaming) {
      msg.streaming = msg.final = false;
      msg.turn_status = status;
      changed = true;
    }
  }
  return changed;
}

export function recordPickup(s, provider, msg, now) {
  const run = turnRun(s, msg.thread_id, msg.turn_id) || restoredRun(s, provider, msg);
  observeProgress(msg, 'pickup', now, '', run);
  if (run !== s.runs[msg.thread_id]) {
    // A batch pickup doesn't itself decide which of the questions is foreground.
    if (s.runs[msg.thread_id]) (s.parkedRuns ||= {})[key(msg.thread_id, msg.turn_id)] = run;
    else saveTurnRun(s, run);
  }
  return run;
}

// Give the resumed operation its own idle window. Never record the choice,
// button labels, or browser contents in the progress summary.
export function recordDecision(s, run, at) {
  if (!run) return;
  const msg = owner(s, run.thread_id, run.turn_id);
  if (!isOpenTurn(msg)) return;
  observeProgress(msg, 'progress', at, 'decision:' + at, run);
}

export function statusForTurn(s, provider, run, draft) {
  const { thread_id: tid, turn_id: id, updated_at: now } = run;
  const msg = owner(s, tid, id);
  const status = run.state || run.status;
  const done = ['completed', 'done'].includes(status);
  if (['waiting_human', 'waiting_input'].includes(status) && !run.approval_hint
      && !s.interactions?.some(i => i.thread_id === tid && (!i.turn_id || i.turn_id === id) && i.status === 'pending')) {
    run.waiting_owner = turnRun(s, tid, id)?.waiting_owner || now;
  }
  if (msg) {
    if (!msg.picked_up_at) {
      msg.picked_up_at = now;
      observeProgress(msg, 'pickup', now);
    }
    msg.turn_status = done ? 'awaiting_reply' : status === 'error' ? 'failed' : 'working';
    const kind = draft ? 'draft' : status === 'error' ? 'failed'
      : ['waiting_input', 'waiting_human'].includes(status) ? 'waiting' : 'progress';
    const progress = observeProgress(msg, kind, now, draft ? String(draft.content || '') : statusSignal(run), run);
    if (draft) {
      draft.progress = progress;
      if (draft.turn_status === 'awaiting_reply') {
        delete draft.turn_status;
        if (provider === 'muse') delete draft.streaming;
      }
    }
    if (done) closeDraft(s, tid, id, 'awaiting_reply');
    if (status === 'error') {
      msg.failure_reason = String(run.status_text || run.phase || '').slice(0, 300);
      closeDraft(s, tid, id, 'failed');
    }
  }
  if (done || status === 'error') releaseTurn(s, provider, tid, id);
  else saveTurnRun(s, run);
}

export function finishTurn(s, provider, reply, covered = []) {
  const { thread_id: tid, turn_id: id } = reply;
  if (reply.proactive && owner(s, tid, id)) return;
  const activeRun = turnRun(s, tid, id);
  const steeredSet = new Set([
    ...(Array.isArray(reply.steered_turn_ids) ? reply.steered_turn_ids : []),
    ...(Array.isArray(activeRun?.steered_turn_ids) ? activeRun.steered_turn_ids : []),
  ]);
  for (const m of s.messages) {
    if (m.role === 'user' && m.thread_id === tid && m.turn_id && m.turn_id !== id
      && m.steered_into_turn_id === id && m.steering_synced_at) {
      steeredSet.add(m.turn_id);
    }
  }
  steeredSet.delete(id);
  if (steeredSet.size) reply.steered_turn_ids = [...steeredSet];
  const ids = new Set([id, ...covered]);
  if (covered.length) reply.covered_turn_ids = [...covered];
  for (const m of s.messages) {
    if (m.role !== 'user' || m.thread_id !== tid || !ids.has(m.turn_id)) continue;
    m.turn_status = 'replied';
    m.replied_at = reply.updated_at;
    const p = observeProgress(m, 'final', reply.updated_at, String(reply.content || ''));
    if (id === m.turn_id) reply.progress = p;
    delete m.failure_reason;
    if (m.turn_id !== id) {
      m.covered_by_turn_id = id;
      closeDraft(s, tid, m.turn_id, 'covered');
    }
  }
  for (const id of ids) releaseTurn(s, provider, tid, id);
}

export function pruneParked(s) {
  if (!s.parkedRuns) return;
  for (const [k, r] of Object.entries(s.parkedRuns)) {
    if (!isOpenTurn(owner(s, r.thread_id, r.turn_id)) || current(s, r.thread_id, r.turn_id)) delete s.parkedRuns[k];
  }
}

// Dots and Muse may work silently. Only expire records without a matching
// run here, including "done" reports whose final answer never arrived.
export function expireMissingReceipts(store, provider, { staleWorkingMs = 30 * 60 * 1000, persist = true } = {}) {
  if (!(staleWorkingMs > 0)) return 0;
  const expired = reconcileTurns(store.state, provider, { staleWorkingMs, pendingCard: store.pendingCard });
  for (const message of expired) store.onTurnExpired?.(message);
  if (expired.length && persist) void store.save();
  return expired.length;
}

// Never dispatch anything here. Lost confirmation is not evidence that the
// remote side did not execute. Only an exact late final may resolve it.
export function reconcileTurns(s, provider, { nowMs = Date.now(), staleWorkingMs = 1800000, startup = false, pendingCard = null } = {}) {
  const changed = new Set();
  const released = new Set();
  const answers = new Map();
  const answeredAt = new Set();
  if (startup) for (const m of s.messages) {
    if (!isFinalReply(m)) continue;
    answers.set(key(m.thread_id, m.turn_id), m);
    if (m.updated_at) answeredAt.add(key(m.thread_id, m.updated_at));
  }
  for (const m of s.messages) {
    if (m.role !== 'user') continue;
    const { thread_id: tid, turn_id: id } = m;
    if (startup && m.turn_status === 'replied' && !m.covered_by_turn_id && provider === 'gemini'
        && !answers.has(key(tid, id)) && m.replied_at && answeredAt.has(key(tid, m.replied_at))) {
      m.previous_replied_at = m.replied_at;
      m.replied_at = null;
      m.turn_status = 'unconfirmed';
      changed.add(m);
    }
    if (m.turn_status === 'expired' || m.turn_status === 'unconfirmed') {
      if (startup && closeDraft(s, tid, id, 'expired')) changed.add(m);
      continue;
    }
    if (!['working', 'awaiting_reply'].includes(m.turn_status)) continue;
    const run = turnRun(s, tid, id);
    const last = ms(m.progress?.last_progress_at) ||
      Math.max(ms(m.picked_up_at || m.created_at), ms(run?.updated_at || run?.started_at));
    const waiting = pendingCard?.(m) || run?.state === 'waiting_human' || run?.status === 'waiting_input'
      || s.interactions.some(i => i.thread_id === tid && i.turn_id === id && i.status === 'pending');
    // Muse can remain silent while doing external work. Only recover abandoned
    // Muse pickups when the durable run itself is missing.
    if (!waiting && last && nowMs - last > staleWorkingMs && (provider === 'gemini' || !run)) {
      expireMessage(s, m, nowMs);
      changed.add(m);
      if (s.parkedRuns) delete s.parkedRuns[key(tid, id)];
      if (current(s, tid, id)) delete s.runs[tid];
      released.add(tid);
    } else if (startup && !run && m.turn_status === 'working') {
      saveTurnRun(s, restoredRun(s, provider, m));
      changed.add(m);
    }
  }
  // Finish classifying all old pickups first. Promoting a sibling inside
  // the loop would make a second orphan look like a live run.
  for (const tid of released) promoteTurn(s, provider, tid);
  if (startup) pruneParked(s);
  return [...changed];
}
