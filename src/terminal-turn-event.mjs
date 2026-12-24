// Large tool results are already durable and available through item paging.
// Walk only up to the budget, without serializing/copying a large turn just to
// discover that its completion event cannot fit in an SSE frame.
export function terminalTurnEvent(turn, maxBytes = 512 * 1024) {
  let remaining = maxBytes; const seen = new WeakSet();
  function fits(value) {
    if (typeof value === 'string') { remaining -= value.length * 6 + 2; return remaining >= 0; }
    if (!value || typeof value !== 'object') { remaining -= 24; return remaining >= 0; }
    if (seen.has(value)) return false;
    seen.add(value);
    for (const [key, child] of Object.entries(value)) {
      remaining -= key.length * 6 + 4;
      if (remaining < 0 || !fits(child)) return false;
    }
    return true;
  }
  if (fits(turn)) return turn;
  return { id: turn.id, rootTurnId: turn.rootTurnId, status: turn.status,
    error: turn.error ? { message: String(turn.error.message || 'Turn failed').slice(0,2000) } : null,
    startedAt: turn.startedAt, completedAt: turn.completedAt, durationMs: turn.durationMs,
    items: [], itemsView: 'notLoaded' };
}
