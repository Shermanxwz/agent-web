// @ts-check
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

export const DEFAULT_CONTEXT_SETTINGS = Object.freeze({ enabled: false, thresholdTokens: 200000 });

/** @param {unknown} value */
export function validateContextSettings(value) {
  const v = /** @type {Record<string, unknown>} */ (value);
  if (!v || typeof v !== 'object' || Array.isArray(v) || Object.keys(v).some(k => !['enabled', 'thresholdTokens'].includes(k))
    || typeof v.enabled !== 'boolean' || !Number.isSafeInteger(v.thresholdTokens)
    || Number(v.thresholdTokens) < 1000 || Number(v.thresholdTokens) > 100000000) {
    throw Object.assign(new Error('Use enabled: boolean and an integer token threshold from 1000 to 100000000.'),
      { code: 'INVALID_CONTEXT_SETTINGS', status: 400 });
  }
  return { enabled: v.enabled, thresholdTokens: Number(v.thresholdTokens) };
}

/** Gateway-owned settings. Reads are fresh across browsers and collection workers. */
export class ContextSettings {
  /** @param {string} file */
  constructor(file) { this.file = file; }
  get() {
    try { return validateContextSettings(JSON.parse(fs.readFileSync(this.file, 'utf8'))); }
    catch (error) {
      if (/** @type {NodeJS.ErrnoException} */ (error).code === 'ENOENT') return { ...DEFAULT_CONTEXT_SETTINGS };
      throw error; // Never turn a corrupt enabled policy into a silently enabled default.
    }
  }
  /** @param {unknown} value */
  set(value) {
    const next = validateContextSettings(value);
    fs.mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 });
    const temporary = this.file + '.' + randomUUID() + '.tmp';
    try { fs.writeFileSync(temporary, JSON.stringify(next) + '\n', { mode: 0o600, flag: 'wx' }); fs.renameSync(temporary, this.file); }
    finally { try { fs.unlinkSync(temporary); } catch { /* renamed or already gone */ } }
    return next;
  }
}
