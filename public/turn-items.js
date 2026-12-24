// Codex numbers reconstructed items locally. The same message can be item-18
// in a summary, item-700 in an item page and msg_… in a live notification.
// Match only across two representations of ONE turn. Never collapse equal
// messages in one source, or two distinct durable ids.
const replayId = id => /^item-\d+$/.test(id);
// A rendered turn can be fed back into the next read. Keep track of which
// rows came only from notifications, so an old streaming draft cannot claim
// its exact id before the newest version is matched to the history page.
// Symbols survive object spreads but never enter JSON or protocol payloads.
const liveOnly = Symbol('liveOnly');
const matchedLiveId = Symbol('matchedLiveId');

function replayKey(item) {
  switch (item.type) {
    case 'agentMessage':
      return typeof item.text === 'string' && item.text.trim() ? JSON.stringify([item.type, item.phase || '', item.text]) : '';
    case 'userMessage':
      return item.content?.length ? JSON.stringify([item.type, item.content]) : '';
    case 'reasoning':
      return item.summary?.length || item.content?.length
        ? JSON.stringify([item.type, item.summary || [], item.content || []]) : '';
    default:
      return '';
  }
}

export function turnItemAliases(snapshot, updates, { renumbered = false } = {}) {
  const aliases = new Map();
  if (!snapshot.length || !updates.length ||
      !(snapshot.some(row => replayId(row?.id)) || updates.some(row => replayId(row?.id)))) return aliases;
  const incoming = new Set(updates.map(row => String(row?.id)));
  const positions = new Map(), candidates = new Map();
  for (let index = 0; index < snapshot.length; index++) {
    const row = snapshot[index];
    if (!row?.id) continue;
    const id = String(row.id);
    positions.set(id, index);
    if (incoming.has(id)) continue; // exact matches always take precedence
    const key = replayKey(row);
    if (!key) continue;
    if (!candidates.has(key)) candidates.set(key, []);
    candidates.get(key).push(index);
  }
  // The summary usually contains just the last assistant message. Walk
  // backwards, pairing occurrences one-to-one between common tool/message ids.
  const lower = [];
  let left = -1;
  for (const row of updates) {
    lower.push(left);
    left = positions.get(String(row?.id)) ?? left;
  }
  let right = snapshot.length;
  for (let index = updates.length - 1; index >= 0; index--) {
    const item = updates[index];
    if (!item?.id) continue;
    const id = String(item.id);
    if (positions.has(id)) { right = positions.get(id); continue; }
    const matches = candidates.get(replayKey(item));
    if (!matches) continue;
    while (matches.length && matches.at(-1) >= right) matches.pop();
    if (!matches.length || matches.at(-1) <= lower[index]) continue;
    const other = snapshot[matches.at(-1)];
    const synthetic = replayId(id), otherSynthetic = replayId(other.id);
    if (synthetic === otherSynthetic && !(renumbered && synthetic)) continue;
    // A later, genuinely repeated message must not steal an established
    // pairing just because its text and phase happen to be identical.
    if (!synthetic && other[matchedLiveId] && other[matchedLiveId] !== id) continue;
    const client = value => value.clientId || value.clientUserMessageId || value.client_user_message_id;
    if (client(item) && client(other) && client(item) !== client(other)) continue;
    right = matches.pop();
    aliases.set(id, String(other.id));
  }
  return aliases;
}

// On short threads the two number ranges can overlap. A summary's "item-3"
// may be the last answer, even though item-3 in the page is a different
// message. Discard that sparse placeholder only if the page contains the
// message itself under another number.
function withoutShiftedPlaceholders(summary, page) {
  const byId = new Map(page.filter(row => replayId(row?.id)).map(row => [row.id, row]));
  if (!byId.size) return summary;
  let keys;
  return summary.filter(row => {
    const sameNumber = byId.get(row?.id);
    if (!sameNumber || sameNumber === row) return true;
    const key = replayKey(row);
    if (!key || key === replayKey(sameNumber)) return true;
    keys ??= new Set(Array.from(byId.values(), replayKey));
    return !keys.has(key);
  });
}

// Both inputs are chronological, but a summary/terminal snapshot may omit
// items already received live. Fill its gaps around shared item IDs instead
// of appending every missing item after the final answer.
export function mergeTurnItems(snapshot = [], live = [], {
  unanchoredBeforeId = '', appendUnseen = false, renumbered = false, preferUpdateIds = false, preferSnapshotFields = false, liveOverlay = false,
} = {}) {
  let aliases;
  if (liveOverlay && snapshot.some(row => row?.[liveOnly]) && snapshot.some(row => replayId(row?.id))) {
    const retained = new Set(live.map(row => String(row?.id)));
    const history = snapshot.filter(row => !row?.[liveOnly] || !retained.has(String(row.id)));
    const matches = turnItemAliases(history, live);
    // Rebuild the stream only with an actual replay anchor. Without one,
    // known placements (including work after the last comment) must stand.
    if (matches.size) { snapshot = history; aliases = matches; }
  }
  if (renumbered && preferUpdateIds) snapshot = withoutShiftedPlaceholders(snapshot, live);
  const base = new Map(), updates = new Map();
  for (const item of snapshot) if (item?.id) base.set(String(item.id), item);
  aliases ??= turnItemAliases(snapshot, live, { renumbered });
  for (const item of live) if (item?.id) {
    const alias = aliases.get(String(item.id)), id = alias || String(item.id);
    const merged = preferSnapshotFields ? { ...item, ...base.get(id) } : { ...base.get(id), ...item };
    if (alias) merged.id = preferUpdateIds && !item[liveOnly] ? item.id : alias;
    if (liveOverlay && alias && replayId(alias) && !replayId(item.id)) merged[matchedLiveId] = String(item.id);
    // Reapplying the same live stream (e.g. a cached paint followed by a
    // quiet refresh) does not turn a draft into an authoritative page row.
    if (liveOverlay) {
      if (!base.has(id)) merged[liveOnly] = true;
    } else if (base.has(id) && (!base.get(id)[liveOnly] || !item[liveOnly])) {
      delete merged[liveOnly];
    }
    updates.set(id, merged);
  }
  const ids = [...base.keys()], indices = new Map(ids.map((id, index) => [id, index])), gaps = new Map();
  let cursor = 0, anchored = false, pending = [];
  const flush = position => { if (pending.length) gaps.set(position, [...(gaps.get(position) || []), ...pending]); pending = []; };
  for (const id of updates.keys()) {
    if (!indices.has(id)) { pending.push(id); continue; }
    const index = indices.get(id);
    flush(Math.max(cursor, index));
    cursor = Math.max(cursor, index + 1); anchored = true;
  }
  // A partial source can have no shared IDs (for example an answer-only
  // completion). An explicit authoritative answer bounds the missing prefix.
  // Live-only work preceding a matched message belongs before that message.
  // Only the unbounded tail goes after an already loaded history prefix.
  flush(appendUnseen ? ids.length : anchored ? cursor : indices.get(String(unanchoredBeforeId)) ?? ids.length);
  const result = [];
  for (let index = 0; index <= ids.length; index++) {
    for (const id of gaps.get(index) || []) result.push(updates.get(id));
    if (index < ids.length) result.push(updates.get(ids[index]) || base.get(ids[index]));
  }
  return result;
}

// A local echo gives us the exact position of a prompt/steer even when its
// official item notification arrives after an assistant item.
export function positionTurnItem(items, itemId, { first = false, beforeId = '', afterId = '' } = {}) {
  const item = items.find(value => String(value?.id || '') === String(itemId));
  if (!item) return items;
  const result = items.filter(value => String(value?.id || '') !== String(itemId));
  let index = first ? 0 : beforeId ? result.findIndex(value => String(value?.id || '') === beforeId) : -1;
  if (index < 0 && afterId) { const previous = result.findIndex(value => String(value?.id || '') === afterId); if (previous >= 0) index = previous + 1; }
  result.splice(index < 0 ? result.length : index, 0, item);
  return result;
}
