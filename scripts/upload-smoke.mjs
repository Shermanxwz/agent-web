import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { CodexAppServer, sanitizedCodexEnv } from '../src/codex-client.mjs';
import { writeAttachmentViaStdio } from '../src/attachment-file-client.mjs';

// Exercise only official local filesystem RPCs: no sign-in, provider request,
// conversation creation or production service restart is needed.
const max = Number(process.env.CWEB_UPLOAD_SMOKE_BYTES || 50 * 1024 * 1024);
if (!Number.isSafeInteger(max) || max < 1024 || max > 50 * 1024 * 1024) {
  throw new Error('CWEB_UPLOAD_SMOKE_BYTES must be between 1024 and 52428800');
}
const codexBin = process.env.CWEB_CODEX_BIN || 'codex';
const base = fs.mkdtempSync(path.join(os.tmpdir(), 'cweb-upload-smoke-'));
const home = path.join(base, 'home');
const codexHome = path.join(home, '.codex');
fs.mkdirSync(codexHome, { recursive: true, mode: 0o700 });
const env = { ...sanitizedCodexEnv(), HOME: home, CODEX_HOME: codexHome };

async function freePort() {
  const server = net.createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  await new Promise((resolve) => server.close(resolve));
  return port;
}

async function probe(client, transport) {
  try {
    await client.start();
    for (const bytes of [...new Set([Math.min(max, 5 * 1024 * 1024), max])]) {
      const file = path.join(base, `${transport}-${bytes}.bin`);
      const expected = Buffer.alloc(bytes, 97);
      const params = { path: file, dataBase64: expected.toString('base64') };
      if (transport === 'websocket') {
        await writeAttachmentViaStdio({ codexBin, workspace: base, experimental: false, rpcTimeoutMs: 90_000,
          maxStdinBufferBytes: 96 * 1024 * 1024, maxJsonlLineBytes: 128 * 1024 * 1024 }, params, null, env);
        assert.equal(client.isReady(), true);
        // A small request still succeeds on the original WebSocket client:
        // the large file must not disconnect it.
        const check = path.join(base, 'websocket-still-alive.txt');
        await client.request('fs/writeFile', { path: check, dataBase64: Buffer.from('alive').toString('base64') });
        fs.unlinkSync(check);
      } else {
        await client.request('fs/writeFile', params);
      }
      assert.deepEqual(fs.readFileSync(file), expected);
      fs.unlinkSync(file);
      process.stdout.write(`NATIVE_UPLOAD_OK transport=${transport} bytes=${bytes} exact=true${transport === 'websocket' ? ' stdioFileHelper=true websocketPreserved=true' : ''}\n`);
    }
  } finally {
    await client.closeAsync();
  }
}

let child = null;
try {
  await probe(new CodexAppServer({ codexBin, cwd: base, env, timeoutMs: 90_000 }), 'stdio');
  const port = await freePort();
  const serverUrl = `ws://127.0.0.1:${port}`;
  child = spawn(codexBin, ['app-server', '--listen', serverUrl], { cwd: base, env, stdio: 'ignore' });
  let spawnError = null;
  child.on('error', (error) => { spawnError = error; });
  let ready = false;
  for (let attempt = 0; attempt < 100; attempt++) {
    if (spawnError) throw spawnError;
    if (child.exitCode !== null) throw new Error(`isolated App Server exited with ${child.exitCode}`);
    try {
      const response = await fetch(`http://127.0.0.1:${port}/readyz`, { signal: AbortSignal.timeout(1000) });
      await response.body?.cancel();
      if (response.ok) { ready = true; break; }
    } catch { /* the isolated listener is still starting */ }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  if (!ready) throw new Error('isolated App Server did not become ready');
  await probe(new CodexAppServer({ transport: 'websocket', serverUrl, timeoutMs: 90_000 }), 'websocket');
  process.stdout.write('UPLOAD_SMOKE_OK modelTurns=0 productionRestarts=0\n');
} finally {
  if (child && child.exitCode === null) {
    const exited = once(child, 'exit');
    const killTimer = setTimeout(() => child.kill('SIGKILL'), 5000);
    child.kill('SIGTERM');
    await exited;
    clearTimeout(killTimer);
  }
  fs.rmSync(base, { recursive: true, force: true });
}
