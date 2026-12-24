// Merge native pages with the external ledger without loading native work items.
// Cursor holds paging positions only, never conversation text.
function invalidCursor() { return Object.assign(new Error('历史分页已失效，请刷新会话。'), { status: 400, code: 'CWEB_HISTORY_CURSOR' }); }
export function encodeCursor(kind, value) { return `cweb-${kind}:v1:${Buffer.from(JSON.stringify(value)).toString('base64url')}`; }
export function decodeCursor(kind, value, scope) {
  if (!value) return null;
  try {
    const prefix = `cweb-${kind}:v1:`;
    if (!String(value).startsWith(prefix) || String(value).length > 16384) throw invalidCursor();
    const row = JSON.parse(Buffer.from(String(value).slice(prefix.length), 'base64url').toString());
    if (row.scope !== scope) throw invalidCursor();
    return row;
  } catch { throw invalidCursor(); }
}

export async function mergeTurnPage({ threadId, params, external, readPage, mapExternal = turn => turn }) {
  const direction = params.sortDirection === 'asc' ? 'asc' : 'desc';
  const scope = `${threadId}:${direction}`;
  const limit = Math.min(100, Math.max(1, Math.trunc(Number(params.limit)) || 10));
  const cursor = decodeCursor('turn', params.cursor, scope) || { scope, native: null, skip: 0, size: limit, external: null, done: false };
  if (!Number.isInteger(cursor.skip) || cursor.skip < 0 || !Number.isInteger(cursor.size) || cursor.size < 1 || cursor.size > 100 || cursor.skip > cursor.size) throw invalidCursor();
  const ext = direction === 'asc' ? external : external.slice().reverse();
  let ei = 0;
  if (cursor.external) {
    const index = ext.findIndex(turn => turn.id === cursor.external);
    if (index < 0) throw invalidCursor();
    ei = index + 1;
  }
  let page = null;
  const seen = new Set();
  async function peek() {
    while (!cursor.done) {
      if (!page) {
        page = await readPage({ ...params, threadId, sortDirection: direction, limit: cursor.size, cursor: cursor.native || undefined });
        if (!Array.isArray(page?.data)) throw new Error('Missing native history page');
      }
      if (cursor.skip < page.data.length) return page.data[cursor.skip];
      const next = page.nextCursor;
      if (!next) { cursor.done = true; return null; }
      const key = JSON.stringify(next);
      if (seen.has(key) || key === JSON.stringify(cursor.native)) throw invalidCursor();
      seen.add(key); cursor.native = next; cursor.skip = 0; page = null;
    }
    return null;
  }
  const data = [];
  const stamp = turn => { const n = Number(turn?.startedAt || turn?.completedAt || 0); return n > 1e12 ? n / 1000 : n; };
  while (data.length < limit) {
    const native = await peek(), other = ext[ei];
    if (!native && !other) break;
    const nativeFirst = native && (!other || (direction === 'asc' ? stamp(native) <= stamp(other) : stamp(native) > stamp(other)));
    if (nativeFirst) { data.push(native); cursor.skip++; }
    else { data.push(mapExternal(other)); cursor.external = other.id; ei++; }
  }
  // No extra read just to discover an empty final page. Existing native metadata
  // is enough to know whether another page is available.
  if (page && cursor.skip >= page.data.length && !page.nextCursor) cursor.done = true;
  return { data, nextCursor: !cursor.done || ei < ext.length ? encodeCursor('turn', cursor) : null };
}
