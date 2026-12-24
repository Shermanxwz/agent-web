import { parentPort, workerData } from 'node:worker_threads';
import { WebSocket } from 'ws';
import { CodexAppServer } from './codex-client.mjs';

const { serverUrl, experimental, threadId, turnId, maxBytes, direct } = workerData;
const fail = (code, status) => Object.assign(new Error(code), { code, status });
const stale = () => fail('CWEB_HISTORY_CURSOR', 409);
const tooLarge = () => fail('CWEB_HISTORY_TOO_LARGE', 413);

// Get a real cursor from the server. Cursors are opaque and may change if a
// turn is appended while reading. Check the selected id before exposing data.
async function findTurn(client) {
  const list = (cursor, limit, itemsView = 'notLoaded') => client.request('thread/turns/list', {
    threadId, limit, itemsView, sortDirection: 'desc', ...(cursor ? { cursor } : {}),
  });
  let cursor;
  const seen = new Set();
  do {
    const indexPage = await list(cursor, 100);
    const index = indexPage.data.findIndex(turn => turn.id === turnId);
    if (index >= 0) {
      if (index > 0) {
        cursor = (await list(cursor, index)).nextCursor;
        if (!cursor) throw stale();
      }
      const turn = (await list(cursor, 1, 'full')).data[0];
      if (turn?.id !== turnId || !Array.isArray(turn.items)) throw stale();
      return turn;
    }
    cursor = indexPage.nextCursor;
    if (seen.has(cursor)) throw stale();
    seen.add(cursor);
  } while (cursor);
  throw stale();
}

async function snapshot(params) {
  const client = new CodexAppServer({
    transport: 'websocket', serverUrl, experimental, maxLineBytes: maxBytes,
    webSocketFactory: url => new WebSocket(url, { maxPayload: maxBytes, perMessageDeflate: false }),
  });
  try {
    if (direct) return await client.request(direct, params);
    return await findTurn(client);
  } catch (error) {
    if (error.cause?.error?.code === 'WS_ERR_UNSUPPORTED_MESSAGE_LENGTH') throw tooLarge();
    if (direct) throw error;
    // Older server versions do not even expose turns/list. This compatibility
    // read is still bounded, isolated and never subscribes to the thread.
    if (error.rpc?.code === -32601) {
      const result = await client.request('thread/read', { threadId, includeTurns: true });
      if (result.thread?.id && result.thread.id !== threadId) throw stale();
      const turn = result.thread?.turns?.find(entry => entry.id === turnId);
      if (Array.isArray(turn?.items)) return turn;
      throw stale();
    }
    throw error;
  } finally {
    client.close();
  }
}

function compactItem(item) {
  if (!item?.id) return item;
  if (!['mcpToolCall','dynamicToolCall','commandExecution'].includes(item.type)) return item;
  const { result, arguments: args, contentItems, aggregatedOutput, ...summary } = item;
  const bytes = Buffer.byteLength(JSON.stringify([result, args, contentItems, aggregatedOutput]));
  if (bytes <= 12 * 1024) return item;
  return { ...summary, cwebOutput: { bytes, cursor: 'cweb-output:' + item.id, hasResult: Boolean(result) } };
}

function turnPage(turn, { cursor, sortDirection, limit, compact }) {
  const descending = sortDirection === 'desc';
  const items = turn.items;
  const token = typeof cursor === 'string' ? cursor : cursor?.value || cursor?.itemId || '';
  const output = token.startsWith('cweb-output:');
  const anchor = token.replace(/^cweb-(?:item|output):/, '');
  const index = token ? items.findIndex(item => String(item.id) === anchor) : (descending ? items.length : -1);
  if (token && index < 0) throw stale();
  const count = output ? 1 : Math.max(1, Math.min(128, Number(limit) || 32));
  const step = descending ? -1 : 1;
  const data = [];
  let size = 0, i = output ? index : index + step;
  for (; i >= 0 && i < items.length && data.length < count; i += step) {
    const item = compact && !output ? compactItem(items[i]) : items[i];
    size += Buffer.byteLength(JSON.stringify(item));
    if (data.length && size > 2 * 1024 * 1024) break;
    if (size > 16 * 1024 * 1024) throw tooLarge();
    data.push({ item, turnId, startedAtMs: turn.startedAt ? turn.startedAt * 1000 : null,
      completedAtMs: turn.completedAt ? turn.completedAt * 1000 : null });
  }
  const more = !output && i >= 0 && i < items.length;
  if (more && !data.at(-1)?.item?.id) throw stale();
  return {
    data,
    nextCursor: more ? 'cweb-item:' + data.at(-1).item.id : null,
    backwardsCursor: data.length ? 'cweb-item:' + data[0].item.id : null,
    cwebItemCount: items.length,
  };
}

let turn;
parentPort.on('message', async options => {
  try {
    if (direct) return parentPort.postMessage({ page: await snapshot(options) });
    turn ??= await snapshot();
    parentPort.postMessage({ page: turnPage(turn, options) });
  } catch (error) {
    if (direct && error.rpc) return parentPort.postMessage({ error: { rpc: error.rpc } });
    const failure = error.cause?.error?.code === 'WS_ERR_UNSUPPORTED_MESSAGE_LENGTH' ? tooLarge() : error;
    parentPort.postMessage({ error: failure.code?.startsWith?.('CWEB_HISTORY_')
      ? { code: failure.code, status: failure.status }
      : { code: 'CWEB_HISTORY_READ_FAILED', status: 502 } });
  }
});
