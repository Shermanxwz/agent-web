import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { readCliVersion, RuntimeDetails } from '../src/runtime-details.mjs';

async function fixture(t, source) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'cweb-cli-version-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'cli');
  await fs.writeFile(file, `#!${process.execPath}\nif(process.argv.slice(2).join(' ')!=='--version')process.exit(2);\n${source}`, { mode: 0o700 });
  return file;
}

test('native --version preserves prereleases and strips terminal escapes without exposing arbitrary output', async t => {
  for (const output of ['codex-cli 0.169.0', '1.5.10', '0.7.4', '\u001b[32m0.2.2-rc.1\u001b[0m']) {
    const file = await fixture(t, `console.log(${JSON.stringify(output)});`);
    const result = await readCliVersion(file);
    assert.equal(result.status, 'available'); assert.match(result.version, /^\d+\.\d+\.\d+/);
  }
  const file = await fixture(t, 'console.error("token=should-not-be-returned");');
  assert.deepEqual(await readCliVersion(file), { status: 'unavailable', version: null, reason: 'invalid_version' });
});

test('failed, missing, oversized and stalled version commands finish with bounded public statuses', async t => {
  const failed = await fixture(t, 'console.error("secret");process.exit(1);');
  const flood = await fixture(t, 'console.log("x".repeat(100000));');
  const stalled = await fixture(t, 'setInterval(()=>{},1000);');
  assert.equal((await readCliVersion(failed)).reason, 'command_failed');
  assert.equal((await readCliVersion(flood)).status, 'unavailable');
  assert.equal((await readCliVersion(stalled, { timeoutMs: 100 })).reason, 'timeout');
  assert.equal((await readCliVersion(failed + '-missing')).reason, 'not_found');
});

test('concurrent readers share a probe; binary replacement and expiration invalidate cached versions', async t => {
  const file = await fixture(t, 'console.log("1.0.0");');
  let calls = 0, release, now = 1000;
  const service = new RuntimeDetails({ now: () => now, env: { PATH: '/usr/bin', HOME: '/home/test', CWEB_TOKEN: 'hidden', OPENAI_API_KEY: 'hidden' },
    probe: async (_file, { env }) => { calls++; assert.equal(env.CWEB_TOKEN, undefined); assert.equal(env.OPENAI_API_KEY, undefined); await new Promise(resolve => { release = resolve; }); return { status: 'available', version: String(calls) + '.0.0' }; } });
  const inputs = [{ id: 'codex', binary: file }];
  const a = service.read(inputs), b = service.read(inputs);
  await new Promise(resolve => setImmediate(resolve)); assert.equal(calls, 1); release();
  assert.deepEqual(await a, await b); await service.read(inputs); assert.equal(calls, 1);
  await fs.writeFile(file, '# changed binary contents\n');
  const changed = service.read(inputs); await new Promise(resolve => setImmediate(resolve)); assert.equal(calls, 2); release(); await changed;
  now += 60_001;
  const expired = service.read(inputs); await new Promise(resolve => setImmediate(resolve)); assert.equal(calls, 3); release(); await expired;
  const missing = await service.read([{ id: 'agy', binary: file + '-missing' }, { id: 'dsh', binary: file, disabled: true }]);
  assert.deepEqual(missing.map(row => row.status), ['not_installed', 'disabled']); assert.equal(calls, 3);
});

test('temporary failure replaces old success and recovers after the shorter failure cache', async t => {
  const file = await fixture(t, ''); let now = 0, broken = true, calls = 0;
  const service = new RuntimeDetails({ now: () => now, probe: async () => { calls++; if (broken) throw Error('private details'); return { status: 'available', version: '1.2.3' }; } });
  const input = [{ id: 'agy', binary: file }];
  assert.equal((await service.read(input))[0].status, 'unavailable');
  broken = false; await service.read(input); assert.equal(calls, 1);
  now = 5001; assert.equal((await service.read(input))[0].version, '1.2.3');
});
