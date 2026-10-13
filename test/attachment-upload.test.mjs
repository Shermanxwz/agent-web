import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable, Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { spawnSync } from 'node:child_process';
import { assertDeclaredAttachmentSize, boundedAttachmentBody, pipeAttachmentBody } from '../src/attachment-upload.mjs';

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
  await assert.rejects(pipeAttachmentBody(request, sink, 1024),
    (error) => error.status === 413 && error.code === 'ATTACHMENT_TOO_LARGE');
  assert.equal(received, 512);
  assert.equal(request.destroyed, false);
  request.destroy();
});

test('an oversized body waits for a delayed staging-file open and close before cleanup', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cweb-upload-close-'));
  const stagingPath = path.join(dir, 'upload.tmp');
  const request = Readable.from([Buffer.alloc(512), Buffer.alloc(513)]);
  let releaseOpen, resolveOpenRequested, resolveDestroyed;
  const openRequested = new Promise(resolve => { resolveOpenRequested = resolve; });
  const destroyed = new Promise(resolve => { resolveDestroyed = resolve; });
  const destination = fs.createWriteStream(stagingPath, { flags: 'wx', mode: 0o600, fs: {
    ...fs,
    open(...args) {
      let released = false;
      releaseOpen = () => { if (!released) { released = true; fs.open(...args); } };
      resolveOpenRequested();
    },
  } });
  const originalDestroy = destination.destroy.bind(destination);
  destination.destroy = error => {
    const result = originalDestroy(error);
    if (error?.code === 'ATTACHMENT_TOO_LARGE') resolveDestroyed();
    return result;
  };
  let settled = false, closedAtCleanup = false;
  const outcome = pipeAttachmentBody(request, destination, 1024)
    .finally(() => { closedAtCleanup = destination.closed; fs.rmSync(stagingPath, { force: true }); })
    .then(() => { settled = true; return null; }, error => { settled = true; return error; });
  try {
    await openRequested;
    await destroyed;
    assert.equal(settled, false, 'the response remains pending while the destination is opening');
    assert.equal(destination.closed, false);
    releaseOpen();
    const error = await outcome;
    assert.equal(error?.status, 413);
    assert.equal(error?.code, 'ATTACHMENT_TOO_LARGE');
    assert.equal(closedAtCleanup, true);
    assert.equal(destination.closed, true);
    assert.deepEqual(fs.readdirSync(dir), []);
    assert.equal(request.destroyed, false, 'the original response socket remains usable');
  } finally {
    releaseOpen?.();
    await outcome;
    if (!destination.closed) await new Promise(resolve => destination.once('close', resolve));
    request.destroy();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a staging-file open error is preserved after the destination closes', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cweb-upload-open-error-'));
  const request = Readable.from([Buffer.alloc(1)]);
  const destination = fs.createWriteStream(path.join(dir, 'missing', 'upload.tmp'), { flags: 'wx' });
  try {
    await assert.rejects(pipeAttachmentBody(request, destination, 1024), { code: 'ENOENT' });
    assert.equal(destination.closed, true);
    assert.deepEqual(fs.readdirSync(dir), []);
  } finally {
    destination.destroy();
    request.destroy();
    fs.rmSync(dir, { recursive: true, force: true });
  }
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
