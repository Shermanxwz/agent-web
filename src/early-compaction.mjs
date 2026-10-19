/** Native load-time overrides. Never force-resume or interrupt an already loaded thread. */
export function nativeCompactionParams(method, params, settings, writable = true, supported = true) {
  if (!writable || !['thread/start', 'thread/resume', 'thread/fork'].includes(method)) return params;
  const policy = settings();
  if (!policy.enabled) return params;
  if (!supported) throw Object.assign(new Error('This runtime cannot configure native auto-compaction on thread load.'),
    { code: 'NATIVE_COMPACTION_UNSUPPORTED', status: 409 });
  return { ...params, config: { ...(params.config || {}),
    model_auto_compact_token_limit: policy.thresholdTokens,
    model_auto_compact_token_limit_scope: 'total' } };
}

/** Observe official compaction lifecycle only; do not schedule additional model requests. */
export class CodexEarlyCompaction {
  constructor() { this.threads = new Map(); }
  record(id) {
    if (!id) return null;
    if (!this.threads.has(id)) this.threads.set(id, { compacting: false, turnId: null, revision: 0 });
    while (this.threads.size > 512) this.threads.delete(this.threads.keys().next().value);
    return this.threads.get(id);
  }
  observe(message) {
    const p = message.params || {}, id = p.threadId || p.thread?.id || p.turn?.threadId;
    const row = this.record(id); if (!row) return;
    if (['turn/started', 'turn/completed', 'thread/status/changed', 'thread/compacted'].includes(message.method)
      || p.item?.type === 'contextCompaction') row.revision++;
    if (message.method === 'thread/compacted'
      || message.method === 'turn/completed' && row.turnId && row.turnId === (p.turnId || p.turn?.id)
      || message.method === 'thread/status/changed' && String(p.status?.type || p.status || '') === 'idle') row.compacting = false;
    if (p.item?.type === 'contextCompaction') {
      row.compacting = message.method !== 'item/completed'; row.turnId = p.turnId || null;
    }
  }
  isCompacting(id) { return this.threads.get(id)?.compacting === true; }
  revision(id) { return this.threads.get(id)?.revision || 0; }
  snapshot(id, value, revision = this.revision(id)) {
    const row = this.threads.get(id), status = (value?.thread || value)?.status;
    if (row && row.revision === revision && String(status?.type || status || '') === 'idle') row.compacting = false;
  }
}
