export function sidebarStatus(thread = {}, activity = null, pendingCount = 0, now = Date.now()) {
  const status = String(activity?.status || thread.status?.type || thread.status || '').toLowerCase().replace(/[\s_-]/g, '');
  const rawFlags = thread.status?.activeFlags || thread.status?.flags || [];
  const flags = Array.isArray(rawFlags) ? rawFlags : [];
  if (pendingCount > 0 || status === 'requiresaction' || status === 'waiting' || flags.some(flag => /waiting|approval|input/i.test(String(flag)))) return { kind: 'waiting', pendingCount };
  if (['error', 'failed'].includes(status)) return { kind: 'error' };
  if (['starting', 'initializing'].includes(status)) return { kind: 'starting' };
  if (['running', 'active', 'inprogress', 'working'].includes(status)) return { kind: 'running', elapsed: activity?.since ? Math.max(0, Math.floor((now - activity.since) / 1000)) : null };
  return { kind: 'idle' };
}

export function observeSidebarActivity(previous, message, now = Date.now()) {
  const method = message?.method || '', params = message?.params || {};
  if (method === 'turn/started') return { status: 'running', since: now };
  if (['turn/completed', 'turn/failed', 'turn/error', 'turn/interrupted', 'turn/aborted', 'turn/cancelled'].includes(method)) return { status: params.turn?.status || (method.includes('failed') || method.includes('error') ? 'failed' : 'idle') };
  if (method === 'thread/status/changed') return { status: params.status?.type || params.status || params.thread?.status?.type || 'idle', since: previous?.since };
  return previous;
}
