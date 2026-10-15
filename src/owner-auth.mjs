import { randomUUID } from 'node:crypto';
import { readFile, rename, rm, writeFile, lstat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { CodexAppServer, sanitizedCodexEnv } from './codex-client.mjs';

const DEFAULT_CODEX = process.env.CWEB_CODEX_BIN || 'codex';
export const OWNER_REFRESH_ARGS = Object.freeze(['app-server', '--listen', 'stdio://']);
const CHECK_MS = 60_000;
const WATCH_MS = 15_000;
const COOLDOWN_MS = 5 * 60_000;
const EXPIRY_WINDOW_MS = 10 * 60_000;
const REFRESH_TIMEOUT_MS = 120_000;

async function readText(file) {
  try { return await readFile(file, 'utf8'); } catch { return ''; }
}

function ownerAccessToken(text) {
  try {
    const token = JSON.parse(text)?.tokens?.access_token;
    return typeof token === 'string' ? token : '';
  } catch { return ''; }
}

// The access token is a JWT. Only its expiry claim is read; the payload and
// token value are never logged.
function jwtExpiryMs(token) {
  try {
    const exp = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString('utf8')).exp;
    return typeof exp === 'number' ? exp * 1000 : null;
  } catch { return null; }
}

// A ChatGPT login is copied with its refresh token blanked, so a collection
// can use the access token but can never rotate the owner's refresh token.
// An API-key login has no tokens and is copied unchanged. Returns null when
// the owner file is missing or unparsable.
export function collectionAuthText(source) {
  let auth;
  try { auth = JSON.parse(source); } catch { return null; }
  if (!auth || typeof auth !== 'object') return null;
  if (!auth.tokens || typeof auth.tokens !== 'object') return source;
  return `${JSON.stringify({ ...auth, tokens: { ...auth.tokens, refresh_token: '' } }, null, 2)}\n`;
}

// Writes the collection's copy by temp file and rename inside its directory,
// so a running sandboxed Codex never sees a half-written login. Returns false
// when nothing changed.
export async function syncCollectionAuth(sourceFile, targetFile) {
  const text = collectionAuthText(await readText(sourceFile));
  if (text === null) {
    await rm(targetFile, { force: true });
    return false;
  }
  try {
    const item = await lstat(targetFile);
    if (item.isFile() && (item.mode & 0o777) === 0o600 && await readFile(targetFile, 'utf8') === text) return false;
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error;
  }
  const temp = `${targetFile}.${randomUUID()}.tmp`;
  try {
    await writeFile(temp, text, { mode: 0o600, flag: 'wx' });
    await rename(temp, targetFile);
  } catch (error) {
    await rm(temp, { force: true });
    throw error;
  }
  return true;
}

export async function runOwnerCodex({ command, cwd, env, timeoutMs, clientFactory = (options) => new CodexAppServer(options) }) {
  const client = clientFactory({ codexBin: command, cwd, env, timeoutMs, initializeTimeoutMs: timeoutMs });
  const timer = setTimeout(() => { client.close(); }, timeoutMs);
  timer.unref?.();
  try {
    await client.start();
    const result = await client.request('account/read', { refreshToken: true });
    if (result?.account?.type !== 'chatgpt') throw new Error('Managed ChatGPT login required for refresh');
    return 0;
  } finally {
    clearTimeout(timer);
    if (client.closeAsync) await client.closeAsync();
    else await client.close();
  }
}

// Keeps collection copies of the owner's login current. The owner's Codex is
// the only process that may refresh the owner's tokens, so near expiry the
// gateway asks account/read to refresh the managed login. No model or conversation is started.
export class OwnerAuth {
  constructor({ sourceCodexHome, codexBin = DEFAULT_CODEX, runner = runOwnerCodex, now = Date.now,
    checkMs = CHECK_MS, watchMs = WATCH_MS, cooldownMs = COOLDOWN_MS, expiryWindowMs = EXPIRY_WINDOW_MS,
    refreshTimeoutMs = REFRESH_TIMEOUT_MS }) {
    this.sourceCodexHome = path.resolve(String(sourceCodexHome));
    this.sourceFile = path.join(this.sourceCodexHome, 'auth.json');
    this.codexBin = codexBin;
    this.runner = runner;
    this.now = now;
    this.checkMs = checkMs;
    this.watchMs = watchMs;
    this.cooldownMs = cooldownMs;
    this.expiryWindowMs = expiryWindowMs;
    this.refreshTimeoutMs = refreshTimeoutMs;
    this.targets = new Set();
    this.timer = null;
    this.watchTimer = null;
    this.inflight = null;
    this.lastAttempt = null;
    this.onOwnerChange = () => { this.syncAll().catch(() => console.error('Owner Codex login copy could not be updated.')); };
  }

  // Called before a runtime starts. Refreshes the owner's login if needed,
  // writes the collection copy, and returns a release function that stops the
  // timers once no collection uses them.
  async attach(targetFile) {
    await this.ensureFresh();
    await syncCollectionAuth(this.sourceFile, targetFile);
    this.targets.add(targetFile);
    this.startTimers();
    return () => this.detach(targetFile);
  }

  detach(targetFile) {
    this.targets.delete(targetFile);
    if (!this.targets.size) this.stopTimers();
  }

  close() {
    this.targets.clear();
    this.stopTimers();
  }

  async syncAll() {
    for (const target of this.targets) await syncCollectionAuth(this.sourceFile, target);
  }

  // Concurrent callers share one refresh. A failed or completed attempt is not
  // repeated for a cooldown, so a broken owner login cannot spawn Codex
  // continuously.
  async ensureFresh() {
    if (this.inflight) return this.inflight;
    if (!(await this.tokenExpiresSoon())) return false;
    if (this.inflight) return this.inflight;
    if (this.lastAttempt !== null && this.now() - this.lastAttempt < this.cooldownMs) return false;
    this.lastAttempt = this.now();
    this.inflight = this.refresh().finally(() => { this.inflight = null; });
    return this.inflight;
  }

  async tokenExpiresSoon() {
    const expiry = jwtExpiryMs(ownerAccessToken(await readText(this.sourceFile)));
    return expiry !== null && expiry - this.now() <= this.expiryWindowMs;
  }

  async refresh() {
    const before = ownerAccessToken(await readText(this.sourceFile));
    let code;
    try {
      code = await this.runner({
        command: this.codexBin,
        args: [...OWNER_REFRESH_ARGS],
        cwd: os.tmpdir(),
        env: { ...sanitizedCodexEnv(process.env), CODEX_HOME: this.sourceCodexHome },
        timeoutMs: this.refreshTimeoutMs,
      });
    } catch {
      console.error('Owner Codex token refresh could not start.');
      return false;
    }
    const after = ownerAccessToken(await readText(this.sourceFile));
    if (code !== 0 || !after || after === before) {
      console.error(`Owner Codex token refresh did not complete (exit ${code}).`);
      return false;
    }
    await this.syncAll();
    console.log('Owner Codex token refreshed; collection login copies updated.');
    return true;
  }

  startTimers() {
    if (this.timer) return;
    // Poll the actual contents: watchFile can miss a replacement before its asynchronous first stat establishes a baseline.
    this.watchTimer = setInterval(this.onOwnerChange, this.watchMs);
    this.watchTimer.unref();
    this.timer = setInterval(() => {
      this.ensureFresh().catch(() => console.error('Owner Codex login check failed.'));
    }, this.checkMs);
    this.timer.unref();
  }

  stopTimers() {
    if (!this.timer) return;
    clearInterval(this.timer);
    this.timer = null;
    clearInterval(this.watchTimer);
    this.watchTimer = null;
  }
}
