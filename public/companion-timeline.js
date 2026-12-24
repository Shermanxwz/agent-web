// The message ordering and the timestamp rendered on its bubble must agree.
export function companionMessageTime(message) {
  return message.role === 'assistant'
    ? message.updated_at || message.created_at
    : message.created_at;
}

export function chronologicalCompanionMessages(messages) {
  return messages
    .map((message) => {
      if (message._optimistic) return { message, time: Infinity };
      const displayTime = companionMessageTime(message);
      // Legacy Muse messages may use numeric Unix seconds or milliseconds.
      const time = typeof displayTime === 'number'
        ? (displayTime > 1e12 ? displayTime : displayTime * 1000)
        : Date.parse(displayTime);
      return { message, time: Number.isFinite(time) ? time : 0 };
    })
    .sort((a, b) => a.time - b.time) // Stable for equal or missing timestamps.
    .map(({ message }) => message);
}

export function moveUpdatedCompanionReplyToTail(messages, message) {
  const index = messages.indexOf(message);
  if (index < 0 || messages.findLastIndex((item) => item.thread_id === message.thread_id) <= index) return;
  messages.splice(index, 1);
  messages.push(message);
}

function parseMsgMs(value) {
  if (typeof value === 'number') return value > 1e12 ? value : value * 1000;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : 0;
}

function absorbedSteeringMatch(userMsg, turnId, group, repliesByTurn, replyLatestMs) {
  if (!userMsg || userMsg.role !== 'user' || !userMsg.turn_id || userMsg.turn_id === turnId) return false;
  if (userMsg.covered_by_turn_id === turnId) return 'explicit';
  if (group.some((r) => Array.isArray(r.covered_turn_ids) && r.covered_turn_ids.includes(userMsg.turn_id))) return 'explicit';
  if (group.some((r) => Array.isArray(r.steered_turn_ids) && r.steered_turn_ids.includes(userMsg.turn_id))) return 'explicit';
  if (userMsg.steered_into_turn_id === turnId && userMsg.steering_synced_at) return 'explicit';
  // Backward-compatible fallback for mid-turn steering persisted before steered_turn_ids existed:
  // a queued_while_running message with no reply of its own that arrived before this reply finished.
  if (userMsg.queued_while_running === true && !(repliesByTurn.get(userMsg.turn_id)?.length > 0)) {
    const userMs = parseMsgMs(companionMessageTime(userMsg));
    if (replyLatestMs > userMs) return 'contiguous';
  }
  return false;
}

// Companions can pick up several questions in one batch. Keep complete independent
// pairs together, while placing combined or mid-turn-steered replies AFTER the
// steering/covered user messages they absorbed so time never runs backwards.
export function companionTimelineEntries(messages, threadId) {
  const items = messages.filter(m => (m.thread_id || 'main') === threadId);
  const replies = new Map();
  for (const m of items) {
    if (m.role === 'user' && m.turn_id) replies.set(m.turn_id, []);
  }
  const anchors = [];
  for (const m of items) {
    const group = replies.get(m.turn_id);
    if (group && m.role === 'assistant' && !m.proactive && !m.turn_id.startsWith('proactive_')) {
      group.push(m);
    } else {
      anchors.push(m);
    }
  }
  const orderedAnchors = chronologicalCompanionMessages(anchors);
  const deferredAfter = new Map();
  const claimed = new Set();

  for (let i = 0; i < orderedAnchors.length; i += 1) {
    const message = orderedAnchors[i];
    if (message.role !== 'user' || !message.turn_id || claimed.has(message.turn_id)) continue;
    const group = replies.get(message.turn_id);
    if (!group || !group.length) continue;
    claimed.add(message.turn_id);
    const replyLatestMs = group.reduce((max, r) => Math.max(max, parseMsgMs(r.updated_at || r.created_at)), 0);
    let targetIdx = i;
    let contiguousOpen = true;
    for (let j = i + 1; j < orderedAnchors.length; j += 1) {
      const candidate = orderedAnchors[j];
      const match = absorbedSteeringMatch(candidate, message.turn_id, group, replies, replyLatestMs);
      if (match === 'explicit') {
        targetIdx = j;
      } else if (match === 'contiguous' && contiguousOpen) {
        targetIdx = j;
      } else if (candidate.role === 'user') {
        contiguousOpen = false;
      }
    }
    const bucket = deferredAfter.get(targetIdx) || [];
    for (const reply of group) {
      bucket.push({
        message: reply,
        time: targetIdx > i ? (reply.updated_at || reply.created_at) : (reply.created_at || reply.updated_at),
      });
    }
    deferredAfter.set(targetIdx, bucket);
  }

  const out = [];
  for (let i = 0; i < orderedAnchors.length; i += 1) {
    const message = orderedAnchors[i];
    out.push({ message, time: companionMessageTime(message) });
    const bucket = deferredAfter.get(i);
    if (bucket && bucket.length) {
      if (bucket.length > 1) {
        bucket.sort((a, b) => parseMsgMs(a.time) - parseMsgMs(b.time));
      }
      out.push(...bucket);
    }
  }
  return out;
}

// Place the live progress card after the active turn AND after any mid-turn
// steering messages absorbed into that running turn, while keeping it above
// unrelated later independent turns.
export function companionActiveRunAnchorId(entries, activeRun) {
  if (!activeRun?.turn_id || !Array.isArray(entries) || !entries.length) return null;
  let anchorIdx = -1;
  const answeredTurnIds = new Set();
  for (let i = 0; i < entries.length; i += 1) {
    const m = entries[i]?.message;
    if (!m) continue;
    if (m.role === 'assistant' && !m.proactive && m.turn_id) answeredTurnIds.add(m.turn_id);
    if (!m.proactive && m.turn_id === activeRun.turn_id) anchorIdx = i;
  }
  if (anchorIdx < 0) return null;

  const explicitSteered = new Set(Array.isArray(activeRun.steered_turn_ids) ? activeRun.steered_turn_ids : []);
  let contiguousOpen = true;
  for (let j = anchorIdx + 1; j < entries.length; j += 1) {
    const m = entries[j]?.message;
    if (!m) continue;
    if (m.role !== 'user') {
      if (!m.proactive && m.turn_id === activeRun.turn_id) {
        anchorIdx = j;
        continue;
      }
      if (!m.proactive) contiguousOpen = false;
      continue;
    }
    const isExplicit = Boolean(
      m.turn_id && (
        explicitSteered.has(m.turn_id)
        || m.covered_by_turn_id === activeRun.turn_id
        || (m.steered_into_turn_id === activeRun.turn_id && (Boolean(m.steering_synced_at) || !answeredTurnIds.has(m.turn_id)))
      ),
    );
    if (isExplicit) {
      anchorIdx = j;
      continue;
    }
    if (contiguousOpen && m.queued_while_running === true && (!m.turn_id || !answeredTurnIds.has(m.turn_id))) {
      anchorIdx = j;
      continue;
    }
    contiguousOpen = false;
  }
  return entries[anchorIdx]?.message?.id || null;
}

export function companionTimeline(messages, threadId, run) {
  const entries = companionTimelineEntries(messages, threadId);
  const activeAnchorId = run?.thread_id === threadId && run.state !== 'done'
    ? companionActiveRunAnchorId(entries, run) : null;
  return { entries, activeAnchorId };
}
