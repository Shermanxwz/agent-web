// On legacy threads the official server accepts turns/list, but not items/list.
// Never receive a whole legacy turn on the connection carrying live SSE events.
// At most one snapshot is resident per gateway, in its own JS heap. For
// paged reads only the requested page crosses back into the gateway. Direct
// full reads keep the caller's original byte ceiling and are never cached.
import { Worker } from 'node:worker_threads';
import { CodexRpcError } from './codex-client.mjs';

const historyError = (code, status = 502) => Object.assign(new Error(code), { code, status });

export class LegacyHistoryReader {
  #active = null;
  #queue = Promise.resolve();
  #waiting = 0;

  constructor({ idleMs = 60_000, deadlineMs = 25_000, maxBytes = 256 * 1024 * 1024 } = {}) {
    this.idleMs = idleMs;
    this.deadlineMs = deadlineMs;
    this.maxBytes = maxBytes;
  }

  read(options) {
    if (options.direct && !['thread/read', 'thread/turns/list'].includes(options.direct)) {
      return Promise.reject(historyError('CWEB_HISTORY_INVALID_METHOD', 400));
    }
    if (this.#waiting >= 12) return Promise.reject(historyError('CWEB_HISTORY_BUSY', 429));
    this.#waiting++;
    const request = this.#queue.then(() => this.#page(options));
    this.#queue = request.catch(() => {}).finally(() => { this.#waiting--; });
    return request;
  }

  async close() {
    const active = this.#active;
    if (!active) return;
    this.#active = null;
    clearTimeout(active.idle);
    await active.worker.terminate();
  }

  async #page({ scope, serverUrl, experimental, params, compact = false, signal, direct, timeoutMs, maxLineBytes }) {
    signal?.throwIfAborted();
    const { threadId, turnId, cursor, sortDirection, limit } = params;
    const key = JSON.stringify([scope, serverUrl, threadId, turnId]);
    // A new first page must see new live items. Continuations remain pinned
    // to the same snapshot and can also resume by item id after eviction.
    if (this.#active && (direct || this.#active.key !== key || (!cursor && Date.now() - this.#active.started > 3_000))) {
      await this.close();
    }
    signal?.throwIfAborted();
    if (!this.#active) {
      const worker = new Worker(new URL('./legacy-history-worker.mjs', import.meta.url), {
        workerData: { serverUrl, experimental, threadId, turnId, direct,
          maxBytes: direct ? Math.min(this.maxBytes, maxLineBytes || this.maxBytes) : this.maxBytes },
        execArgv: [],
      });
      this.#active = { worker, key, started: Date.now() };
      worker.on('error', () => { if (this.#active?.worker === worker) void this.close(); });
      worker.once('exit', () => { if (this.#active?.worker === worker) this.#active = null; });
    }
    const active = this.#active, worker = active.worker;
    clearTimeout(active.idle);
    worker.ref();
    try {
      return await new Promise((resolve, reject) => {
        const finish = (error, result) => {
          clearTimeout(deadline);
          worker.off('message', receive);
          worker.off('exit', exit);
          signal?.removeEventListener('abort', abort);
          if (error) reject(error); else resolve(result);
        };
        const receive = ({ error, page }) => {
          if (error?.rpc) return finish(new CodexRpcError(error.rpc.message, error.rpc));
          finish(error ? historyError(error.code, error.status) : null, page);
        };
        const exit = () => finish(historyError('CWEB_HISTORY_READ_FAILED'));
        const abort = () => finish(historyError('CODEX_RPC_ABORTED', 499));
        const deadline = setTimeout(() => finish(historyError('CWEB_HISTORY_TIMEOUT', 504)),
          Math.min(timeoutMs || this.deadlineMs, this.deadlineMs));
        worker.once('message', receive);
        worker.once('exit', exit);
        signal?.addEventListener('abort', abort, { once: true });
        worker.postMessage(direct ? params : { cursor, sortDirection, limit, compact });
      });
    } catch (error) {
      await this.close();
      throw error;
    } finally {
      if (this.#active === active) {
        if (direct) await this.close();
        else active.idle = setTimeout(() => this.close(), this.idleMs).unref();
      }
      worker.unref();
    }
  }
}
