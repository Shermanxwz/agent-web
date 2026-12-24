// The official loaded-thread list is process-wide; event subscriptions belong
// to a connection. A new WebSocket can read an active thread without receiving
// any of its notifications. Reattach loaded, persisted threads with the native
// lightweight resume, leaving cold history and external-only threads alone.
import { readRecordedRolloutModel } from './shared-mcp.mjs';

const clients = new WeakMap();

// A missed completion may already be beyond the first page. Read only turn
// summaries and guard against a broken cursor repeating the same page.
export async function findNativeTurn(client, threadId, turnId, timeoutMs, signal) {
  const seen = new Set();
  const deadline = Date.now() + timeoutMs;
  let cursor;
  do {
    const page = await client.request('thread/turns/list', {
      threadId, limit: 50, sortDirection: 'desc', itemsView: 'notLoaded', ...(cursor ? { cursor } : {}),
    }, Math.max(1, deadline - Date.now()), signal);
    const turn = (page.data || page.turns || []).find(t => t.id === turnId);
    if (turn) return turn;
    cursor = page.nextCursor;
    if (!cursor || seen.has(cursor)) return;
    seen.add(cursor);
  } while (!signal?.aborted && Date.now() < deadline);
}

function subscriptions(client) {
  let state = clients.get(client);
  if (!state || state.generation !== client.generation) {
    state = { generation: client.generation, threads: new Map() };
    clients.set(client, state);
  }
  return state.threads;
}

export function forgetThreadSubscription(client, threadId) {
  subscriptions(client).delete(String(threadId || ''));
}

export async function ensureLoadedThreadSubscription(client, thread, resumeDescriptor) {
  const id = String(thread?.id || '');
  const status = thread?.status?.type || thread?.status;
  if (!id || !thread?.path || !['active', 'idle'].includes(status)
    || !resumeDescriptor?.paramsSchema?.properties?.excludeTurns) return;
  if (client.threadPolicy && !await client.threadPolicy.canSubscribe(id)) return;
  const threads = subscriptions(client);
  if (threads.has(id)) return threads.get(id);
  // Do not inherit a browser read's cancellation or its model/permission
  // overrides. Other readers share this subscription on the same connection.
  // When resuming a persisted rollout, pass its own recorded rollout model so
  // codex app-server does not substitute the runtime default model and emit a
  // spurious "session was recorded with model X" warning toast.
  const fields = resumeDescriptor?.paramsSchema?.properties || {};
  const pending = Promise.resolve().then(async () => {
    const recordedModel = fields.model && thread?.path
      ? await readRecordedRolloutModel(thread.path)
      : '';
    return client.request('thread/resume', {
      threadId: id,
      excludeTurns: true,
      ...(recordedModel ? { model: recordedModel } : {}),
    }, 10_000);
  });
  threads.set(id, pending);
  while (threads.size > 512) threads.delete(threads.keys().next().value);
  try {
    const result = await pending;
    // Retain the subscription, not its old settings snapshot. Replaying the
    // first resume response can undo a later confirmed Plan-mode change.
    if (threads.get(id) === pending) threads.set(id, undefined);
    return result;
  }
  catch (error) {
    if (threads.get(id) === pending) threads.delete(id);
    throw error;
  }
}
