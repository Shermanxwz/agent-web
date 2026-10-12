import test from 'node:test';
import assert from 'node:assert/strict';
import { Readable, Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { spawnSync } from 'node:child_process';
import { assertDeclaredAttachmentSize, boundedAttachmentBody } from '../src/attachment-upload.mjs';

test('declared oversized attachments are rejected before receiving their bytes', () => {
  assert.doesNotThrow(() => assertDeclaredAttachmentSize(undefined, 1024));
  assert.doesNotThrow(() => assertDeclaredAttachmentSize('1024', 1024));
  assert.throws(() => assertDeclaredAttachmentSize('1025', 1024),
    (error) => error.status === 413 && error.code === 'ATTACHMENT_TOO_LARGE');
});

test('chunked attachments are counted and the response socket is not destroyed on overflow', async () => {
  const request = Readable.from([Buffer.alloc(512), Buffer.alloc(513), Buffer.alloc(1024)]);
  let received = 0;
  const sink = new Writable({ write(chunk, _encoding, done) { received += chunk.length; done(); } });
  await assert.rejects(pipeline(boundedAttachmentBody(request, 1024), sink),
    (error) => error.status === 413 && error.code === 'ATTACHMENT_TOO_LARGE');
  assert.equal(received, 512);
  assert.equal(request.destroyed, false);
  request.destroy();
});

test('an attachment exactly at the configured limit passes without truncation', async () => {
  const request = Readable.from([Buffer.alloc(512, 1), Buffer.alloc(512, 2)]);
  const chunks = [];
  await pipeline(boundedAttachmentBody(request, 1024), new Writable({
    write(chunk, _encoding, done) { chunks.push(chunk); done(); },
  }));
  assert.deepEqual(Buffer.concat(chunks), Buffer.concat([Buffer.alloc(512, 1), Buffer.alloc(512, 2)]));
});

function uploadConfig(overrides = {}) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('CWEB_')));
  const result = spawnSync(process.execPath, ['--input-type=module', '-e',
    "import {config} from './src/config.mjs'; process.stdout.write(JSON.stringify({file:config.maxAttachmentBytes,buffer:config.maxStdinBufferBytes,json:config.bodyLimit}));"],
  { env: { ...env, ...overrides }, encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
}

test('default transport and JSON budgets cover a 50 MiB file and ten image previews', () => {
  const limits = uploadConfig();
  assert.equal(limits.file, 50 * 1024 * 1024);
  assert.equal(limits.buffer, 96 * 1024 * 1024);
  assert.ok(4 * Math.ceil(limits.file / 3) + 64 * 1024 <= limits.buffer);
  assert.equal(limits.json, 16 * 1024 * 1024);
  assert.ok(10 * 1_100_000 < limits.json);
});

test('an explicitly smaller transport buffer lowers the effective upload limit', () => {
  const limits = uploadConfig({ CWEB_MAX_STDIN_BUFFER: String(4 * 1024 * 1024) });
  assert.ok(limits.file < 3 * 1024 * 1024);
  assert.ok(4 * Math.ceil(limits.file / 3) + 64 * 1024 <= limits.buffer);
});
