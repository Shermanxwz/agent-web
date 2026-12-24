import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { stripVTControlCharacters } from 'node:util';

// Only fixed, locally configured CLI binaries are queried. No model, login,
// session creation or provider-private endpoint is involved.
export function readCliVersion(binary, { env, timeoutMs = 4000 } = {}) {
  return new Promise(resolve => {
    const child = execFile(binary, ['--version'], {
      env, timeout: timeoutMs, killSignal: 'SIGKILL', maxBuffer: 16 * 1024,
      encoding: 'utf8', windowsHide: true, shell: false,
    }, (error, stdout, stderr) => {
      if (error) return resolve({ status: 'unavailable', version: null,
        reason: error.code === 'ENOENT' ? 'not_found' : error.killed ? 'timeout' : 'command_failed' });
      const pattern = /^(?:(?:codex(?:-cli)?|agy|antigravity(?:-cli)?|dsh|deepseek(?: harness)?)(?:\s+version)?\s*[: ]\s*)?v?(\d+\.\d+\.\d+(?:-[\w.-]+)?(?:\+[\w.-]+)?)$/i;
      for (const line of stripVTControlCharacters(`${stdout}\n${stderr}`).split(/\r?\n/)) {
        const match = line.trim().match(pattern);
        if (match && match[1].length <= 96) return resolve({ status: 'available', version: match[1], reason: null });
      }
      // Never return arbitrary CLI output: it may contain paths or credentials.
      resolve({ status: 'unavailable', version: null, reason: 'invalid_version' });
    });
    child.stdin?.end();
  });
}

function executable(binary, env) {
  if (!binary) return null;
  const candidates = binary.includes(path.sep) ? [path.resolve(binary)]
    : String(env.PATH || '').split(path.delimiter).filter(Boolean).map(dir => path.resolve(dir, binary));
  for (const file of candidates) {
    try {
      fs.accessSync(file, fs.constants.X_OK);
      const stat = fs.statSync(file, { bigint: true });
      if (!stat.isFile()) continue;
      return { file, fingerprint: [file, fs.realpathSync(file), stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(':') };
    } catch { /* Next PATH entry, or explicitly not detected. */ }
  }
  return null;
}

export class RuntimeDetails {
  constructor({ probe = readCliVersion, now = Date.now, env = process.env } = {}) {
    this.probe = probe; this.now = now; this.cache = new Map();
    // A version query needs executable discovery, not Web/provider credentials.
    this.env = Object.fromEntries(Object.entries(env).filter(([key]) =>
      ['PATH', 'HOME', 'USERPROFILE', 'SystemRoot', 'SYSTEMROOT', 'PATHEXT', 'TMPDIR', 'TEMP', 'TMP', 'LANG', 'LC_ALL'].includes(key)));
    this.env.NO_COLOR = '1';
  }

  async read(descriptors) {
    return Promise.all(descriptors.map(async ({ id, binary, disabled = false }) => {
      const found = disabled ? null : executable(binary, this.env);
      if (!found) {
        this.cache.delete(id);
        return { id, status: disabled ? 'disabled' : 'not_installed', version: null, checkedAt: this.now(), source: null };
      }
      const cached = this.cache.get(id);
      if (cached?.fingerprint === found.fingerprint && (cached.pending || cached.expires > this.now())) return cached.pending || cached.value;
      const entry = { fingerprint: found.fingerprint };
      const pending = Promise.resolve().then(() => this.probe(found.file, { env: this.env }))
        .catch(() => ({ status: 'unavailable', version: null, reason: 'command_failed' }))
        .then(result => {
          const value = { id, ...result, checkedAt: this.now(), source: 'cli-version' };
          entry.value = value; entry.pending = null;
          entry.expires = this.now() + (value.status === 'available' ? 60_000 : 5000);
          return value;
        });
      entry.pending = pending; this.cache.set(id, entry);
      return pending;
    }));
  }
}
