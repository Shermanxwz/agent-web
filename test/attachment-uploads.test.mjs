import test from 'node:test';
import assert from 'node:assert/strict';
import { UploadQueue, uploadFile } from '../public/attachment-uploads.js';

function xhr() {
  return { upload: {}, headers: {}, open(method, url) { this.method = method; this.url = url; }, setRequestHeader(key, value) { this.headers[key] = value; }, send(file) { this.file = file; }, abort() { this.onabort(); } };
}
test('upload preserves headers, reports progress, and reads the attachment acknowledgment', async () => {
  const request = xhr(), progress = [], file = { size: 10 };
  const result = uploadFile({ url: '/api/attachments?collection=c-test', file, headers: { 'X-CWEB-Workspace': '/work' }, onProgress: value => progress.push(value), xhrFactory: () => request });
  request.upload.onprogress({ lengthComputable: true, loaded: 5, total: 10 });
  request.status = 201; request.responseText = '{"attachment":{"path":"/work/file"}}'; request.onload();
  assert.deepEqual(progress, [0.5]); assert.equal(request.method, 'POST'); assert.equal(request.withCredentials, true);
  assert.equal(request.file, file); assert.equal(request.headers['X-CWEB-Workspace'], '/work'); assert.equal((await result).attachment.path, '/work/file');
});
test('removing an attachment aborts its own upload, while a pre-cancelled upload never starts', async () => {
  const controller = new AbortController(), request = xhr();
  const result = uploadFile({ url: '/upload', file: {}, signal: controller.signal, xhrFactory: () => request });
  controller.abort(); await assert.rejects(result, error => error.name === 'AbortError');
  const cancelled = uploadFile({ url: '/upload', file: {}, signal: controller.signal, xhrFactory: () => xhr() });
  await assert.rejects(cancelled, error => error.name === 'AbortError');
});
test('upload errors include a retryable failure without submitting a model turn', async () => {
  const request = xhr(); const result = uploadFile({ url: '/upload', file: {}, xhrFactory: () => request });
  request.status = 503; request.responseText = '{"message":"temporary failure"}'; request.onload();
  await assert.rejects(result, error => error.status === 503 && error.message === 'temporary failure');
});
test('upload queue caps concurrency and continues after a failed file', async () => {
  const queue = new UploadQueue(2); let active = 0, maximum = 0;
  const jobs = Array.from({ length: 5 }, (_, index) => queue.run(async () => { active++; maximum = Math.max(maximum, active); await new Promise(resolve => setTimeout(resolve, 5)); active--; if (index === 2) throw Error('file failed'); return index; }));
  const results = await Promise.allSettled(jobs); assert.equal(maximum, 2); assert.equal(results.filter(item => item.status === 'fulfilled').length, 4);
});
