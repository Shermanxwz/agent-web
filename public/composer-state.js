// Browser-only convenience state. It never changes official conversation history.
export function composerScopeKey({ origin = '', host = 'local', collection = '', project = '', thread = '' } = {}) {
  return [origin, host, collection || '_regular', project || '_', thread || '_home'].map(value => encodeURIComponent(String(value))).join(':');
}

export class DraftStore {
  constructor(storage) { this.storage = storage; this.memory = new Map(); }
  key(scope) { return scope.startsWith('cweb:managed:') ? `${scope}:cweb_draft_v1` : `cweb_draft_v1:${scope}`; }
  read(scope) {
    if (this.memory.has(scope)) return this.memory.get(scope);
    try { return String(this.storage?.getItem(this.key(scope)) || ''); } catch { return ''; }
  }
  save(scope, text) {
    const value = String(text || ''); this.memory.set(scope, value);
    try {
      if (value) this.storage?.setItem(this.key(scope), value); else this.storage?.removeItem(this.key(scope));
      return true;
    } catch { return false; }
  }
  clear(scope) { this.memory.delete(scope); try { this.storage?.removeItem(this.key(scope)); } catch { /* optional storage */ } }
  saveAttachments(scope, items) {
    const ready = items.filter(item => item.remotePath).map(item => ({ id: item.id, uploadId: item.uploadId, name: item.name, type: item.type, size: item.size, isImage: Boolean(item.isImage), remotePath: item.remotePath }));
    try { const key = `${this.key(scope)}:attachments`; if (ready.length) this.storage?.setItem(key, JSON.stringify(ready)); else this.storage?.removeItem(key); } catch { /* optional storage */ }
  }
  readAttachments(scope) {
    try {
      const items = JSON.parse(this.storage?.getItem(`${this.key(scope)}:attachments`) || '[]');
      return Array.isArray(items) ? items.filter(item => item && typeof item.remotePath === 'string' && item.remotePath.startsWith('/') && !item.remotePath.includes('\0') && typeof item.name === 'string').slice(0, 10) : [];
    } catch { return []; }
  }
}

// Reserve synchronously, before the action's first await. Keyboard, mouse and
// touch submissions all enter this same boundary, including attachment uploads.
export class SubmissionGate {
  constructor() { this.pending = new Map(); }
  busy(scope) { return this.pending.has(scope); }
  run(scope, action) {
    const existing = this.pending.get(scope); if (existing) return existing;
    const task = Promise.resolve().then(action);
    this.pending.set(scope, task);
    task.finally(() => { if (this.pending.get(scope) === task) this.pending.delete(scope); }).catch(() => {});
    return task;
  }
}

export function submissionStorageKey(base, thread) { return `${base}:thread:${encodeURIComponent(String(thread || '_home'))}`; }
