import assert from 'node:assert/strict';
import test from 'node:test';

import {
  MAX_COMPANION_UPLOAD_BYTES,
  attachmentStatusLabel,
  createCompanionDraftStore,
  createCompanionQueue,
  extractClipboardFiles,
  formatCompanionUploadError,
  mergeRestoredDraftText,
  normalizeUploadFilename,
  uploadCompanionAttachment,
} from '../public/companion-queue.js';

const tr = (zh) => zh;

function makeMemoryStorage() {
  const map = new Map();
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => { map.set(k, String(v)); },
    removeItem: (k) => { map.delete(k); },
  };
}

test('extractClipboardFiles prefers DataTransferItem files and falls back to clipboardData.files', () => {
  const f1 = { name: 'a.png', type: 'image/png' };
  const f2 = { name: 'b.png', type: 'image/png' };
  assert.deepEqual(
    extractClipboardFiles({
      items: [{ kind: 'string', getAsFile: () => null }, { kind: 'file', getAsFile: () => f1 }],
      files: [f2],
    }),
    [f1],
  );
  assert.deepEqual(extractClipboardFiles({ items: [], files: [f2] }), [f2]);
  assert.deepEqual(extractClipboardFiles(null), []);
});

test('normalizeUploadFilename preserves explicit filenames and names unnamed pasted screenshots', () => {
  assert.equal(normalizeUploadFilename({ name: 'report.pdf', type: 'application/pdf' }, tr), 'report.pdf');
  const imgName = normalizeUploadFilename({ name: '', type: 'image/png' }, tr);
  assert.match(imgName, /^剪贴板图片-\d+\.png$/);
  const jpgName = normalizeUploadFilename({ name: '', type: 'image/jpeg' }, tr);
  assert.match(jpgName, /^剪贴板图片-\d+\.jpg$/);
});

test('formatCompanionUploadError produces human-readable errors for 413/401/502/timeout', () => {
  assert.match(formatCompanionUploadError({ status: 413, message: 'HTTP 413' }, tr), /文件过大.*20 MB/);
  assert.match(formatCompanionUploadError({ code: 'FILE_TOO_LARGE' }, tr), /文件过大.*20 MB/);
  assert.match(formatCompanionUploadError({ status: 401 }, tr), /登录状态已过期/);
  assert.match(formatCompanionUploadError({ status: 504, code: 'UPLOAD_TIMEOUT' }, tr), /上传超时/);
  assert.match(formatCompanionUploadError({ status: 502 }, tr), /服务暂时不可用/);
  assert.equal(MAX_COMPANION_UPLOAD_BYTES, 20 * 1024 * 1024);
  assert.equal(attachmentStatusLabel({ uploadStatus: 'queued' }, tr), '排队中');
});

test('createCompanionDraftStore isolates text and uploaded attachments per companion and per thread', () => {
  const storage = makeMemoryStorage();
  const gemDrafts = createCompanionDraftStore('gemini', storage);
  const dotsDrafts = createCompanionDraftStore('dots', storage);

  gemDrafts.saveText('main', 'Gemini main draft');
  gemDrafts.saveText('topic_2', 'Gemini topic 2 draft');
  dotsDrafts.saveText('main', 'Dots main draft');
  gemDrafts.saveAttachments('main', [
    { name: 'ok.png', stored_name: 'abc_ok.png', mime: 'image/png', size: 1200, uploadStatus: 'uploaded' },
    { name: 'fail.png', stored_name: '', mime: 'image/png', size: 1200, uploadStatus: 'error' },
    { name: 'busy.png', stored_name: '', mime: 'image/png', size: 1200, uploadStatus: 'uploading' },
  ]);

  assert.equal(gemDrafts.readText('main'), 'Gemini main draft');
  assert.equal(gemDrafts.readText('topic_2'), 'Gemini topic 2 draft');
  assert.equal(dotsDrafts.readText('main'), 'Dots main draft');

  // Fresh instance reading from persistent storage recovers only uploaded attachments
  const reloadedGem = createCompanionDraftStore('gemini', storage);
  assert.equal(reloadedGem.readText('main'), 'Gemini main draft');
  const persistedAtts = reloadedGem.readAttachments('main');
  assert.equal(persistedAtts.length, 1);
  assert.equal(persistedAtts[0].stored_name, 'abc_ok.png');

  reloadedGem.clear('main');
  assert.equal(reloadedGem.readText('main'), '');
  assert.deepEqual(reloadedGem.readAttachments('main'), []);
  assert.equal(reloadedGem.readText('topic_2'), 'Gemini topic 2 draft');
});

test('mergeRestoredDraftText merges restored queued text with existing composer input instead of clobbering it', () => {
  let focused = false;
  let selection = null;
  const fakeInput = {
    value: '正在写的新消息',
    style: { height: '' },
    scrollHeight: 80,
    focus: () => { focused = true; },
    setSelectionRange: (a, b) => { selection = [a, b]; },
  };
  mergeRestoredDraftText(fakeInput, '队列里的旧消息');
  assert.equal(fakeInput.value, '队列里的旧消息\n\n正在写的新消息');
  assert.equal(focused, true);
  assert.deepEqual(selection, [fakeInput.value.length, fakeInput.value.length]);
});

test('uploadCompanionAttachment streams raw binary with X-CWEB-Filename and reports friendly HTTP 413', async () => {
  const sentRequests = [];
  class FakeXhr {
    constructor() {
      this.headers = {};
      this.upload = {};
      this.status = 200;
      this.responseText = '';
      sentRequests.push(this);
    }
    open(method, url) { this.method = method; this.url = url; }
    setRequestHeader(k, v) { this.headers[k] = v; }
    send(body) {
      this.body = body;
      this.upload.onprogress?.({ lengthComputable: true, loaded: 50, total: 100 });
      if (this.url.includes('too-big')) {
        this.status = 413;
        this.responseText = '<html>413 Request Entity Too Large</html>';
      } else {
        this.status = 200;
        this.responseText = JSON.stringify({
          ok: true,
          attachment: { name: 'pic.png', stored_name: '123_pic.png', size: 100, mime: 'image/png', is_image: true },
        });
      }
      this.onload?.();
    }
    abort() { this.onabort?.(); }
  }

  const fileObj = { name: '截图.png', type: 'image/png', size: 100 };
  const progress = [];
  const entry = { name: '截图.png', mime: 'image/png' };
  const uploaded = await uploadCompanionAttachment({
    url: '/api/gemini/upload',
    file: fileObj,
    entry,
    tr,
    onProgress: (f) => progress.push(f),
    xhrFactory: () => new FakeXhr(),
  });
  assert.equal(uploaded.stored_name, '123_pic.png');
  assert.equal(sentRequests[0].body, fileObj);
  assert.equal(sentRequests[0].headers['Content-Type'], 'image/png');
  assert.equal(sentRequests[0].headers['X-CWEB-Filename'], encodeURIComponent('截图.png'));
  assert.deepEqual(progress, [0.5, 1]);

  await assert.rejects(
    () => uploadCompanionAttachment({
      url: '/api/gemini/upload?too-big=1',
      file: fileObj,
      entry: { name: 'big.png', mime: 'image/png' },
      tr,
      xhrFactory: () => new FakeXhr(),
    }),
    /文件过大.*20 MB/,
  );
});

test('createCompanionQueue syncs with server queue API and rolls back optimistic enqueue on error', async () => {
  const calls = [];
  let shouldFail = false;
  let activeTid = 'main';
  const apiJson = async (url, opts = {}) => {
    calls.push({ url, method: opts.method || 'GET', body: opts.body ? JSON.parse(opts.body) : null });
    if (shouldFail) throw new Error('Server offline');
    const body = opts.body ? JSON.parse(opts.body) : {};
    return {
      ok: true,
      item: { id: body.id, thread_id: body.thread_id, text: body.text, attachments: body.attachments || [] },
      queue: [{ id: body.id, thread_id: body.thread_id, text: body.text, attachments: body.attachments || [] }],
    };
  };

  const toasts = [];
  const q = createCompanionQueue({
    containerEl: null,
    queueUrl: '/api/gemini/queue',
    apiJson,
    getThreadId: () => activeTid,
    isRunning: () => true,
    onToast: (m, kind) => toasts.push({ m, kind }),
    tr,
  });

  await q.enqueue({ threadId: 'main', text: 'Persist me' });
  assert.equal(q.count('main'), 1);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, '/api/gemini/queue');
  assert.equal(calls[0].method, 'POST');
  assert.equal(toasts.length, 1);

  shouldFail = true;
  await assert.rejects(() => q.enqueue({ threadId: 'main', text: 'Will fail' }), /Server offline/);
  // Rolled back cleanly so only the first item remains
  assert.equal(q.count('main'), 1);
  assert.equal(q.getList('main')[0].text, 'Persist me');
});
