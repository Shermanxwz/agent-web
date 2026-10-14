// Raw-file uploads use the existing authenticated endpoint. XHR is used only
// here because fetch does not expose upload progress in the browser.
export class UploadQueue {
  constructor(limit = 2) { this.limit = limit; this.active = 0; this.jobs = []; }
  run(action) { return new Promise((resolve, reject) => { this.jobs.push({ action, resolve, reject }); this.drain(); }); }
  drain() {
    while (this.active < this.limit && this.jobs.length) {
      const job = this.jobs.shift(); this.active++;
      Promise.resolve().then(job.action).then(job.resolve, job.reject).finally(() => { this.active--; this.drain(); });
    }
  }
}

export function uploadFile({ url, file, headers = {}, signal, onProgress = () => {}, timeoutMs = 150_000, xhrFactory = () => new XMLHttpRequest() }) {
  return new Promise((resolve, reject) => {
    const xhr = xhrFactory();
    const abort = () => xhr.abort();
    const finish = () => signal?.removeEventListener('abort', abort);
    const fail = (message, code, status = 0) => { finish(); reject(Object.assign(new Error(message), { code, status })); };
    if (signal?.aborted) { reject(new DOMException('Upload cancelled', 'AbortError')); return; }
    xhr.open('POST', url); xhr.withCredentials = true; xhr.timeout = timeoutMs;
    for (const [name, value] of Object.entries(headers)) xhr.setRequestHeader(name, value);
    xhr.upload.onprogress = event => { if (event.lengthComputable && event.total > 0) onProgress(Math.min(1, event.loaded / event.total)); };
    xhr.onload = () => {
      finish(); let body = {};
      try { body = JSON.parse(xhr.responseText || '{}'); } catch { /* error below */ }
      if (xhr.status < 200 || xhr.status >= 300) { reject(Object.assign(new Error(body.message || body.error || `HTTP ${xhr.status}`), { status: xhr.status, body })); return; }
      resolve(body);
    };
    xhr.onerror = () => fail('Upload connection failed', 'UPLOAD_CONNECTION_FAILED');
    xhr.ontimeout = () => fail('Upload timed out', 'UPLOAD_TIMEOUT', 504);
    xhr.onabort = () => { finish(); reject(new DOMException('Upload cancelled', 'AbortError')); };
    signal?.addEventListener('abort', abort, { once: true });
    try { xhr.send(file); } catch (error) { finish(); reject(error); }
  });
}
