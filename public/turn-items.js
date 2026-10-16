// Both inputs are chronological, but a summary/terminal snapshot may omit
// items already received live. Fill its gaps around shared item IDs instead
// of appending every missing item after the final answer.
export function mergeTurnItems(snapshot = [], live = [], { unanchoredBeforeId = '' } = {}) {
  const base = new Map(), updates = new Map();
  for (const item of snapshot) if (item?.id) base.set(String(item.id), item);
  for (const item of live) if (item?.id) updates.set(String(item.id), { ...base.get(String(item.id)), ...item });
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
  flush(anchored ? cursor : indices.get(String(unanchoredBeforeId)) ?? ids.length);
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
