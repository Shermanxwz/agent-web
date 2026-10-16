// Only read-only item-history requests may be retried. Keep the official cursor
// until a whole page has arrived; never treat an interrupted body as an empty page.
export function retryableHistoryRead(error) {
  return error?.name !== 'AbortError' && (error?.code === 'CWEB_HTTP_TIMEOUT' ||
    error?.code === 'CWEB_INVALID_RESPONSE' || error?.name === 'TypeError' ||
    [408, 429, 502, 503, 504].includes(Number(error?.status)));
}

export async function readHistoryItems({threadId, turnId, readPage, rows, nextCursor,
  signal, checkpoint = {}, maxPages = Infinity, limit = 32, onProgress}) {
  checkpoint.items ??= [];
  checkpoint.seen ??= new Set();
  checkpoint.pages ??= 0;
  checkpoint.limit ??= limit;
  let pages = 0;
  const progress = detail => onProgress?.(checkpoint.items.length, checkpoint.pages, detail);
  while (!checkpoint.complete) {
    let page;
    for (let attempt = 0; ; attempt++) {
      signal?.throwIfAborted();
      const params = {threadId: String(threadId), turnId: String(turnId),
        limit: checkpoint.limit, sortDirection: 'desc'};
      if (checkpoint.cursor) params.cursor = checkpoint.cursor;
      try {
        page = await readPage(params, {signal, timeoutMs: [12_000, 20_000, 30_000][attempt]});
        if (!page || ![page.data, page.items, page.turns].some(Array.isArray)) {
          throw Object.assign(new Error('Missing history page'), {code: 'CWEB_INVALID_RESPONSE'});
        }
        break;
      } catch (error) {
        if (signal?.aborted || !retryableHistoryRead(error) || attempt >= 2) throw error;
        checkpoint.limit = Math.max(1, Math.floor(checkpoint.limit / 4));
        progress({retrying: true, attempt: attempt + 1});
      }
    }
    const next = nextCursor(page), key = next == null ? null : JSON.stringify(next);
    if (key !== null && (checkpoint.seen.has(key) || key === JSON.stringify(checkpoint.cursor))) {
      throw Object.assign(new Error('Official history cursor did not advance'), {code: 'CWEB_HISTORY_CURSOR'});
    }
    checkpoint.items.push(...rows(page));
    checkpoint.pages++; pages++;
    checkpoint.cursor = next;
    checkpoint.complete = next == null;
    if (key !== null) checkpoint.seen.add(key);
    progress({retrying: false});
    if (pages >= maxPages) break;
  }
  return {items: checkpoint.items.slice().reverse(), partial: !checkpoint.complete};
}
