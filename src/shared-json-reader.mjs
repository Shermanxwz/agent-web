import { readFile } from 'node:fs/promises';

// Coalesce concurrent reads of the same immutable file version. Large ledgers
// are weakly retained: callers can share them without pinning history in RAM.
export class SharedJsonReader {
  constructor({ read = file => readFile(file, 'utf8') } = {}) {
    this.read = read;
    this.entries = new Map();
  }
  invalidate(file) { this.entries.delete(file); }
  async load(file, stat) {
    const version = `${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;
    const previous = this.entries.get(file);
    if (previous?.version === version) {
      if (previous.pending) return previous.pending;
      const value = previous.value?.deref();
      if (value) return value;
    }
    const entry = { version };
    this.entries.set(file, entry);
    while (this.entries.size > 64) this.entries.delete(this.entries.keys().next().value);
    entry.pending = this.read(file).then(text => {
      const value = JSON.parse(text);
      if (value && typeof value === 'object') entry.value = new WeakRef(value);
      return value;
    }).finally(() => { entry.pending = null; });
    return entry.pending;
  }
}
