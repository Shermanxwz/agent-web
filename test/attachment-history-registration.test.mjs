import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';

const source = fs.readFileSync(new URL('../src/server.mjs', import.meta.url), 'utf8');
const start = source.indexOf('async function receiveAttachment(req, res) {');
const end = source.indexOf('\nfunction rejectConversationCollectionScope', start);
assert.ok(start >= 0 && end > start);
const implementation = source.slice(start, end);

async function upload({ cacheError = false, cacheResult = 'cached-image.png', writeError = false, type = 'image/png' } = {}) {
  const events = [], bytes = Buffer.from('synthetic upload');
  const storedPath = '/fixture/.cweb-uploads/upload-12345678/file-12345678-test.png';
  const sandbox = {
    req: { headers: { 'content-type': type } }, res: {}, Buffer, path, randomUUID: () => 'fixture',
    config: { stateDir: '/state', maxAttachmentBytes: 1024 }, hostConfig: { codexTransport: 'stdio' },
    registry: { getRequest: () => true }, methodAllowed: () => true,
    assertDeclaredAttachmentSize: () => {},
    encodedAttachmentHeader: (_, name) => ({ 'X-CWEB-Workspace': '/fixture', 'X-CWEB-Batch': 'upload-12345678', 'X-CWEB-File': 'file-12345678', 'X-CWEB-Filename': 'test.png' })[name],
    collectionContext: { getStore: () => null }, trackedAttachmentWorkspaces: new Set(),
    attachmentFilePath: () => storedPath, rememberAttachmentWorkspace: () => {}, attachmentStagingDirectory: () => '/staging',
    fs: { mkdirSync() {}, createWriteStream() { return {}; }, statSync() { return { size: bytes.length }; },
      readFileSync() { return bytes.toString('base64'); }, rmSync() { events.push('cleanup'); } },
    pipeAttachmentBody: async () => {}, requestDisconnectSignal: () => ({ signal: null, cleanup() {} }),
    requestOfficial: async method => { events.push(method); if (writeError && method === 'fs/writeFile') throw new Error('fixture write failed'); },
    indexConversationFiles(action, file) { assert.equal(action, 'upload'); assert.equal(file, storedPath); },
    historyAssets: () => ({ async registerLocalImage(file, value, mime) {
      events.push('register'); assert.equal(file, storedPath); assert.deepEqual(value, bytes); assert.equal(mime, type);
      if (cacheError) throw new Error('fixture cache unavailable');
      return cacheResult;
    } }),
    json: (_, status, body) => { events.push('response'); return { status, body }; },
    ATTACHMENT_RETENTION_DAYS: 7, ATTACHMENT_DIRECTORY: '.cweb-uploads',
  };
  const result = await vm.runInNewContext(`${implementation}; receiveAttachment(req, res)`, sandbox);
  return { result, events };
}

test('successful official image writes register upload bytes before acknowledgment', async () => {
  const { result, events } = await upload();
  assert.equal(result.status, 200);
  assert.equal(result.body.attachment.localImagePreviewReady, true);
  assert.deepEqual(events, ['fs/createDirectory', 'fs/writeFile', 'register', 'response', 'cleanup']);
});

test('optional image cache failure preserves the successful official upload result', async () => {
  const { result, events } = await upload({ cacheError: true });
  assert.equal(result.status, 200);
  assert.equal(result.body.attachment.localImagePreviewReady, false);
  assert.ok(events.includes('response'));
});

test('non-images are not registered and failed official writes are not acknowledged', async () => {
  const plain = await upload({ type: 'text/plain' });
  assert.equal(plain.events.includes('register'), false);
  assert.equal(plain.result.body.attachment.localImagePreviewReady, false);
  await assert.rejects(upload({ writeError: true }), /fixture write failed/);
});

test('images with no cache registration keep the data URL preview fallback', async () => {
  for (const cacheResult of [null, undefined, '']) {
    const { result } = await upload({ cacheResult: cacheResult ?? null });
    assert.equal(result.status, 200);
    assert.equal(result.body.attachment.localImagePreviewReady, false);
  }
});
