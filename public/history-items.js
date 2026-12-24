// Only read-only item-history requests may be retried. Keep the official cursor
// until a whole page has arrived; never treat an interrupted body as an empty page.
export function retryableHistoryRead(error) {
  if (/^(?:CWEB_HISTORY_|CODEX_WEBSOCKET_|CODEX_PROTOCOL_|CODEX_APP_SERVER_EXITED)/.test(error?.code || '')) return false;
  return error?.name !== 'AbortError' && (error?.code === 'CWEB_HTTP_TIMEOUT' ||
    error?.code === 'CWEB_INVALID_RESPONSE' || error?.name === 'TypeError' ||
    [408, 429, 502, 503, 504].includes(Number(error?.status)));
}

export async function readHistoryItems({threadId, turnId, readPage, rows, nextCursor,
  signal, checkpoint = {}, maxPages = Infinity, limit = 32, onProgress, stopAtItemId = ''}) {
  checkpoint.items ??= [];
  checkpoint.seen ??= new Set();
  checkpoint.pages ??= 0;
  checkpoint.limit ??= limit;
  let pages = 0, coveredBoundary = false;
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
        signal?.throwIfAborted();
        if (page?.cwebHistoryDeferred) return { deferred: true };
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
    const items = rows(page);
    checkpoint.items.push(...items);
    if (Number.isSafeInteger(page.cwebItemCount) && page.cwebItemCount > 0) {
      checkpoint.total = page.cwebItemCount;
      // Isolated legacy pages are byte-bounded even when many rows are tiny.
      if (!checkpoint.pages && limit >= 32) checkpoint.limit = 128;
    }
    // A caller with an already complete prefix may read just the new suffix.
    // The cursor still reports physical EOF independently of that overlap.
    coveredBoundary = Boolean(stopAtItemId && items.some(item => String(item?.id || '') === String(stopAtItemId)));
    checkpoint.pages++; pages++;
    checkpoint.cursor = next;
    checkpoint.complete = next == null;
    if (key !== null) checkpoint.seen.add(key);
    progress({retrying: false});
    if (coveredBoundary || pages >= maxPages) break;
  }
  return {items: checkpoint.items.slice().reverse(), partial: !checkpoint.complete, coveredBoundary};
}
