import { timestampMs } from './thread-recency.js';

export function sidebarTurnTiming(thread = {}, activity = null) {
  const turnId = String(thread.activeTurnId || ''), since = timestampMs(thread.activeTurnStartedAt) || null;
  if (activity?.turnId && !activity.terminal) {
    if (turnId === activity.turnId) return { turnId, since: since || activity.since || null };
    if (!turnId || !since || !activity.since || since <= activity.since) return { turnId: activity.turnId, since: activity.since || null };
  }
  return { turnId, since: since || (!turnId && !activity?.terminal ? activity?.since : null) || null };
}

export function sidebarStatus(thread = {}, activity = null, pendingCount = 0, now = Date.now()) {
  const activeTurnId = String(thread.activeTurnId || '');
  const snapshotActive = ['active', 'running', 'inProgress'].includes(thread.status?.type || thread.status);
  const snapshotRunning = activeTurnId ? (activity?.turnId !== activeTurnId || !activity?.terminal) : snapshotActive && !activity?.terminal;
  const status = String(snapshotRunning ? 'running' : activity?.status || thread.status?.type || thread.status || '').toLowerCase().replace(/[\s_-]/g, '');
  const rawFlags = thread.status?.activeFlags || thread.status?.flags || [];
  const flags = Array.isArray(rawFlags) ? rawFlags : [];
  if (pendingCount > 0 || status === 'requiresaction' || status === 'waiting' || flags.some(flag => /waiting|approval|input/i.test(String(flag)))) return { kind: 'waiting', pendingCount };
  if (['error', 'failed'].includes(status)) return { kind: 'error' };
  if (['starting', 'initializing'].includes(status)) return { kind: 'starting' };
  const { since } = sidebarTurnTiming(thread, activity);
  if (['running', 'active', 'inprogress', 'working'].includes(status)) return { kind: 'running', elapsed: since ? Math.max(0, Math.floor((now - since) / 1000)) : null };
  return { kind: 'idle' };
}

export function observeSidebarActivity(previous, message) {
  const method = message?.method || '', params = message?.params || {};
  const turnId = String(params.turnId || params.turn?.id || '');
  if (method === 'turn/started') return { status: 'running', since: timestampMs(params.turn?.startedAt ?? params.startedAt) || (previous?.turnId === turnId ? previous.since : null), turnId, terminal: false };
  if (['turn/completed', 'turn/failed', 'turn/error', 'turn/interrupted', 'turn/aborted', 'turn/cancelled'].includes(method)) {
    if (turnId && previous?.turnId && previous.turnId !== turnId) return previous;
    return { status: params.turn?.status || (method.includes('failed') || method.includes('error') ? 'failed' : 'idle'), turnId, terminal: true };
  }
  if (method === 'thread/status/changed') {
    if (params.activeTurnId === previous?.turnId && previous?.terminal) return previous;
    if (params.activeTurnId && previous?.since && timestampMs(params.activeTurnStartedAt) > 0 && timestampMs(params.activeTurnStartedAt) < previous.since) return previous;
    if (params.activeTurnId) return {
      status: 'running', turnId: String(params.activeTurnId), terminal: false,
      since: timestampMs(params.activeTurnStartedAt) || (previous?.turnId === params.activeTurnId ? previous.since : null),
    };
    // The native Codex thread is idle while an external engine owns its turn.
    // That notification must not stop a live Harness/AGY indicator.
    if (previous?.turnId?.startsWith('turn-ext-') && !previous.terminal) return previous;
    return { ...previous, status: params.status?.type || params.status || params.thread?.status?.type || 'idle' };
  }
  if (turnId && (method === 'turn/progress' || (method === 'item/started' && params.item?.type !== 'contextCompaction') || /^item\/.+\/delta$/.test(method))) {
    if (previous?.terminal && previous.turnId === turnId) return previous;
    if (previous?.turnId && !previous.terminal && previous.turnId !== turnId) return previous;
    return { status: 'running', since: previous?.turnId === turnId ? previous.since : null, turnId, terminal: false };
  }
  return previous;
}
