import { releaseTurn } from './turn-state.mjs';
import { observeProgress } from './progress.mjs';

// The UI and the worker bridge may both have seen the same card. Commit
// one explicit decision synchronously, before any network delivery begins.
export function resolveOwnerAction(store, body) {
  const id = String(body?.interaction_id || '').trim();
  const card = store.state.interactions.find(i => i.id === id);
  const reject = (status, error) => ({ response: { status, ok: false, data: { ok: false, error } } });
  if (!card) return reject(404, 'INTERACTION_NOT_FOUND');
  if (card.status !== 'pending') return reject(409, 'INTERACTION_ALREADY_CLOSED');
  if ((body.thread_id && body.thread_id !== card.thread_id) || (body.turn_id && body.turn_id !== card.turn_id)) {
    return reject(409, 'INTERACTION_TURN_MISMATCH');
  }
  const actionId = String(body.action_id || '').trim();
  const label = String(body.label || '').trim();
  if (!actionId && !label) return reject(400, 'INTERACTION_CHOICE_REQUIRED');
  const options = card.buttons || card.actions || [];
  const selected = options.filter(b => (!actionId || b.id === actionId) && (!label || b.label === label));
  const custom = actionId === 'custom' && label && !['approval', 'confirm'].includes(card.kind);
  if (options.length && selected.length !== 1 && !custom) return reject(400, 'INTERACTION_INVALID_CHOICE');
  const item = store.resolveInteraction(id, {
    actionId: selected[0]?.id || actionId, label: selected[0]?.label || label,
    note: String(body.note || ''), resolvedBy: 'owner',
  });
  return { item };
}

export function stoppedTurn(message) {
  return ['interrupted', 'timed_out'].includes(message?.turn_status);
}

export function cancelCompanionTurn(store, { threadId, turnId, taskId, reason, provider }) {
  // Both identities are checked when available. A dispatch can be waiting on
  // its webhook even though the user record already exists in the store.
  const internalTask = String(threadId).startsWith('cweb_');
  if (!threadId || (internalTask ? !taskId : !turnId || store.state.runs[threadId]?.turn_id !== turnId)) return null;
  const msg = store.state.messages.find(m => m.thread_id === threadId && m.role === 'user'
    && (!internalTask || m.task_id === taskId) && (!turnId || m.turn_id === turnId));
  if (!msg || stoppedTurn(msg)) return null;
  const sameTurn = item => item.thread_id === threadId && item.turn_id === msg.turn_id;
  if (store.state.messages.some(m => sameTurn(m) && m.role === 'assistant' && m.final !== false && !m.streaming)) return null;
  const now = new Date().toISOString();
  msg.turn_status = reason === 'timed_out' ? 'timed_out' : 'interrupted';
  msg.updated_at = msg.stopped_at = now;
  observeProgress(msg, msg.turn_status, now);
  releaseTurn(store.state, provider, threadId, msg.turn_id);
  for (const entry of store.state.interactions) {
    if (sameTurn(entry) && entry.status === 'pending') {
      entry.status = 'cancelled';
      entry.resolved_at = now;
    }
  }
  // A partial remains available for history but is never a final reply.
  for (const draft of store.state.messages) {
    if (draft.role !== 'assistant' || !sameTurn(draft)) continue;
    draft.turn_status = msg.turn_status;
    draft.streaming = draft.final = false;
    draft.updated_at = now;
  }
  void store.save();
  return msg;
}

export function stopNotice(msg) {
  return {
    thread_id: msg.thread_id, turn_id: msg.turn_id, status: msg.turn_status,
    stop_requested: true, instruction: 'Stop this turn immediately. Do not run additional actions or submit more replies for it.',
  };
}
