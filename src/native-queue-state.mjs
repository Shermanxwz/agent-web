import { ensureLoadedThreadSubscription } from './thread-subscriptions.mjs';

// The gateway connection may be newer than the running turn. Use the mapped
// client for reads, but cache subscriptions on the actual transport and ID.
export async function readNativeQueueState({ client, transport, registry, threadId, waitingFor = null }) {
  if (!client) return { state: 'idle' }; // No attached native thread.
  const { thread } = await client.request('thread/read', { threadId, includeTurns: false }, 5000);
  const status = String(thread?.status?.type || thread?.status || '').toLowerCase();
  const active = status === 'active';
  if (!active && status !== 'idle' && status !== 'notloaded') return { state: 'unknown' };
  if (!active && !waitingFor) return { state: 'idle', status };

  if (active) {
    await ensureLoadedThreadSubscription(transport, thread, registry.getRequest('thread/resume'));
  }
  let turn;
  if (registry.getRequest('thread/turns/list')) {
    const page = await client.request('thread/turns/list', {
      threadId, limit: 1, sortDirection: 'desc', itemsView: 'notLoaded',
    }, 5000);
    turn = (page.data || page.turns)?.[0];
  }
  if (active) {
    return { state: 'active', turnId: turn?.status === 'inProgress' ? turn.id : '' };
  }
  // A terminal notification could have been lost between read and subscribe.
  // Never turn a failed/interrupted turn into a successful automatic delivery.
  if (!turn?.id || (waitingFor.turnId && turn.id !== waitingFor.turnId) || turn.status === 'inProgress') {
    return { state: 'unknown' };
  }
  return { state: turn.status === 'completed' ? 'idle' : 'paused', status };
}
