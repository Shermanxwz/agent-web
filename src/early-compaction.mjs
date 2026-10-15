import { EarlyCompactionGate } from './context-settings.mjs';

// Only sessions explicitly written through this gateway are eligible. Never
// resume or interrupt another client's running conversation to compact it.
export class CodexEarlyCompaction {
  constructor({ settings, writable, request, supported, warn }) {
    Object.assign(this, { settings, writable, request, supported, warn });
    this.threads = new Map();
  }
  record(id) {
    if (!id) return null;
    if (!this.threads.has(id)) this.threads.set(id, { gate: new EarlyCompactionGate(), owned: false, compacting: false, turns: new Set(), revision: 0 });
    while (this.threads.size > 512) this.threads.delete(this.threads.keys().next().value);
    return this.threads.get(id);
  }
  own(id) { const row = this.record(id); if (row) { row.owned = true; void this.maybe(id); } }
  observe(message) {
    const p = message.params || {}, id = p.threadId || p.thread?.id || p.turn?.threadId;
    const row = this.record(id); if (!row) return;
    if (message.method === 'thread/compacted') { row.compacting = false; row.gate.nativeCompaction(); }
    if (['turn/started','turn/completed','thread/status/changed'].includes(message.method) || p.item?.type === 'contextCompaction') row.revision++;
    if (message.method === 'thread/tokenUsage/updated') row.gate.observe((p.tokenUsage || p.usage)?.last?.inputTokens);
    const turnId = p.turnId || p.turn?.id;
    if (message.method === 'turn/started') { if (turnId) row.turns.add(turnId); row.gate.busy = true; }
    if (message.method === 'thread/status/changed') {
      row.gate.busy = String(p.status?.type || p.status || '') !== 'idle';
      if (!row.gate.busy) { row.turns.clear(); row.compacting = false; row.gate.finish(); }
    }
    if (message.method === 'turn/completed') {
      if (turnId) row.turns.delete(turnId);
      row.gate.busy = row.turns.size > 0;
      if (!row.gate.busy) { row.compacting = false; row.gate.finish(); }
    }
    if (p.item?.type === 'contextCompaction') {
      row.compacting = message.method !== 'item/completed';
      row.gate.nativeCompaction();
    }
    void this.maybe(id);
  }
  isCompacting(id) { return this.threads.get(id)?.compacting === true; }
  revision(id) { return this.threads.get(id)?.revision || 0; }
  snapshot(id, value, revision = this.revision(id)) {
    const row = this.threads.get(id), status = (value?.thread || value)?.status;
    if (row && row.revision === revision && String(status?.type || status || '') === 'idle') {
      row.turns.clear(); row.gate.busy = false; row.compacting = false; row.gate.finish();
    }
  }
  async maybe(id) {
    const row = this.threads.get(id);
    if (!row?.owned || row.compacting || !this.writable() || !this.supported()) return;
    try {
      const settings = this.settings();
      if (!row.gate.reserve(settings)) return;
      const nativeGeneration = row.gate.compactions;
      const value = await this.request('thread/read', { threadId: id, includeTurns: false });
      if (nativeGeneration !== row.gate.compactions) return;
      const status = (value.thread || value)?.status;
      const current = this.settings();
      if (!current.enabled || current.thresholdTokens !== settings.thresholdTokens || !this.writable()
        || row.compacting || row.gate.busy || String(status?.type || status || '') !== 'idle') { row.gate.defer(); return; }
      row.compacting = true;
      await this.request('thread/compact/start', { threadId: id });
      // The acknowledgement is not completion. The official lifecycle releases
      // the reservation; no repeated request is sent if the outcome is unknown.
    } catch (error) {
      if (!row.compacting || !['CODEX_RPC_TIMEOUT', 'CODEX_WEBSOCKET_DISCONNECTED', 'CODEX_APP_SERVER_EXITED'].includes(error.code)) { row.compacting = false; row.gate.finish(); }
      this.warn(error);
    }
  }
}
