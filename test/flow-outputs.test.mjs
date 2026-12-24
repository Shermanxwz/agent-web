import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { createFlowCreditsHandler } from '../src/flow-credits.mjs';

test('Flow outputs endpoint enforces auth & containment, previews inline without deleting, and auto-destroys after download', async () => {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'cweb-flow-outputs-'));
  const outputsDir = path.join(tmpDir, 'outputs');
  await fsp.mkdir(outputsDir, { recursive: true });
  const imgBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
  const sampleFile = path.join(outputsDir, 'aplus-600x450.png');
  const outsideFile = path.join(tmpDir, 'AGENTS.md');
  const txtFile = path.join(outputsDir, 'notes.txt');
  await fsp.writeFile(sampleFile, imgBytes);
  await fsp.writeFile(outsideFile, 'secret');
  await fsp.writeFile(txtFile, 'plain text');

  let authed = true;
  const flowApi = createFlowCreditsHandler({
    config: {},
    json: (res, status, data) => {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(data));
    },
    readJson: async () => ({}),
    requireAuth: (req, res) => {
      if (!authed) {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'AUTH_REQUIRED' }));
        return false;
      }
      return true;
    },
    requireOrigin: () => true,
    outputsDir,
    burnAfterDownloadMs: 45,
  });

  const server = http.createServer((req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    void flowApi(req, res, url);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;

  try {
    // 1. Unauthenticated blocked
    authed = false;
    const unauth = await fetch(`${base}/api/flow/outputs/aplus-600x450.png`);
    assert.equal(unauth.status, 401);
    authed = true;

    // 2. Traversal & unsupported extension blocked
    const trav = await fetch(`${base}/api/flow/outputs/..%2FAGENTS.md`);
    assert.equal(trav.status, 400);
    const badExt = await fetch(`${base}/api/flow/outputs/notes.txt`);
    assert.equal(badExt.status, 415);

    // 3. Inline preview serves image and does NOT destroy file
    const preview = await fetch(`${base}/api/flow/outputs/aplus-600x450.png`);
    assert.equal(preview.status, 200);
    assert.equal(preview.headers.get('content-type'), 'image/png');
    assert.match(preview.headers.get('content-disposition') || '', /^inline;/);
    assert.equal(preview.headers.get('x-flow-auto-delete-seconds'), null);
    assert.deepEqual(Buffer.from(await preview.arrayBuffer()), imgBytes);
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(fs.existsSync(sampleFile), true, 'inline preview must not delete output file');

    // 4. HEAD download must NOT destroy file
    const headRes = await fetch(`${base}/api/flow/outputs/aplus-600x450.png?download=1`, { method: 'HEAD' });
    assert.equal(headRes.status, 200);
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(fs.existsSync(sampleFile), true, 'HEAD request must not delete output file');

    // 5. GET ?download=1 streams attachment and auto-destroys after burn grace window
    const dl = await fetch(`${base}/api/flow/outputs/aplus-600x450.png?download=1`);
    assert.equal(dl.status, 200);
    assert.match(dl.headers.get('content-disposition') || '', /^attachment;/);
    assert.ok(Number(dl.headers.get('x-flow-auto-delete-seconds')) >= 1);
    assert.deepEqual(Buffer.from(await dl.arrayBuffer()), imgBytes);

    await new Promise((r) => setTimeout(r, 90));
    assert.equal(fs.existsSync(sampleFile), false, 'downloaded file must auto-delete after grace window');

    // 6. Subsequent fetch cleanly returns 404
    const afterBurn = await fetch(`${base}/api/flow/outputs/aplus-600x450.png`);
    assert.equal(afterBurn.status, 404);
  } finally {
    flowApi._clearBurnTimers();
    await new Promise((resolve) => server.close(resolve));
    await fsp.rm(tmpDir, { recursive: true, force: true });
  }
});
