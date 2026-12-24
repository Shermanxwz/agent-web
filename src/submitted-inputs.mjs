import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';

const hash = value => createHash('sha256').update(value).digest('hex');
const clientId = item => String(item?.clientId || item?.clientUserMessageId || item?.client_user_message_id || '');
const failure = (code, message, status = 409) => Object.assign(new Error(message), { code, status });

// An accepted native turn can compact for minutes before its userMessage
// exists. These are Web submission receipts, NOT native history items. Never
// infer an answer/status, replay input, or edit Codex's rollout/index here.
export class SubmittedInputs {
  constructor(root, { log = console, maxPending = 128, maxBytes = 32 * 1024 * 1024 } = {}) {
    this.root = root; this.log = log; this.maxPending = maxPending; this.maxBytes = maxBytes;
    this.locks = new Map(); this.inflight = new Map(); this.unsaved = new Map();
  }
  file(threadId) { return path.join(this.root, `${hash(threadId)}.json`); }
  async exclusive(threadId, callback) {
    const prior = this.locks.get(threadId) || Promise.resolve();
    const next = prior.catch(() => {}).then(callback);
    this.locks.set(threadId, next);
    try { return await next; }
    finally { if (this.locks.get(threadId) === next) this.locks.delete(threadId); }
  }
  async read(threadId) {
    if (this.unsaved.has(threadId)) return structuredClone(this.unsaved.get(threadId));
    try {
      const value = JSON.parse(await fs.readFile(this.file(threadId), 'utf8'));
      if (value.version !== 1 || value.threadId !== threadId || !Array.isArray(value.receipts)) throw new Error('Invalid submission receipts');
      return value.receipts;
    } catch (error) { if (error.code === 'ENOENT') return []; throw error; }
  }
  async write(threadId, receipts) {
    const file = this.file(threadId);
    if (!receipts.length) { await fs.rm(file, { force: true }); this.unsaved.delete(threadId); return; }
    const bytes = JSON.stringify({ version: 1, threadId, receipts });
    if (Buffer.byteLength(bytes) > this.maxBytes) throw failure('SUBMISSION_STORAGE_FULL', '发送记录暂存空间不足，请稍后重试。', 503);
    await fs.mkdir(this.root, { recursive: true, mode: 0o700 });
    const temporary = `${file}.${randomUUID()}.tmp`;
    try {
      const handle = await fs.open(temporary, 'wx', 0o600);
      try { await handle.writeFile(bytes); await handle.sync(); } finally { await handle.close(); }
      await fs.rename(temporary, file);
      this.unsaved.delete(threadId);
    } finally { await fs.rm(temporary, { force: true }).catch(() => {}); }
  }
  submit(method, params, send) {
    const id = String(params?.clientUserMessageId || ''), threadId = String(params?.threadId || '');
    if (method === 'thread/delete' && threadId) return send().then(async result => {
      await this.exclusive(threadId, () => this.write(threadId, []));
      return result;
    });
    if (!['turn/start', 'turn/steer'].includes(method) || !threadId || !id || !Array.isArray(params.input)) return send();
    const fingerprint = hash(JSON.stringify([method, params.input, params.expectedTurnId || '']));
    const key = JSON.stringify([threadId, id]);
    const pending = this.inflight.get(key);
    if (pending) return pending.fingerprint === fingerprint ? pending.promise : Promise.reject(failure('SUBMISSION_ID_CONFLICT', '消息编号已用于不同内容。'));
    const promise = this.dispatch(method, params, send, { id, threadId, fingerprint });
    this.inflight.set(key, { fingerprint, promise });
    promise.finally(() => { if (this.inflight.get(key)?.promise === promise) this.inflight.delete(key); }).catch(() => {});
    return promise;
  }
  async dispatch(method, params, send, { id, threadId, fingerprint }) {
    let existing;
    await this.exclusive(threadId, async () => {
      const receipts = await this.read(threadId);
      existing = receipts.find(row => row.id === id);
      if (existing) {
        if (existing.fingerprint !== fingerprint) throw failure('SUBMISSION_ID_CONFLICT', '消息编号已用于不同内容。');
        if (!existing.accepted) throw failure('SUBMISSION_ACCEPTANCE_UNKNOWN', '此前发送结果尚未确认，请等待会话记录同步，不要重复发送。', 503);
        return;
      }
      if (receipts.length >= this.maxPending) throw failure('SUBMISSION_STORAGE_FULL', '尚有过多发送记录等待同步，请稍后重试。', 503);
      await this.write(threadId, [...receipts, { id, method, fingerprint, input: params.input, sentAt: Date.now() }]);
    });
    if (existing?.accepted) return existing.accepted;
    let result;
    try { result = await send(); }
    catch (error) {
      // Only a definite rejection permits reuse of the client ID. Disconnects
      // and timeouts may have happened after the native runtime accepted it.
      const uncertain = error.scheduleNotDelivered !== true && ['CODEX_RPC_TIMEOUT', 'CODEX_APP_SERVER_EXITED', 'CODEX_WEBSOCKET_DISCONNECTED'].includes(error.code);
      if (!uncertain) await this.exclusive(threadId, async () => {
        await this.write(threadId, (await this.read(threadId)).filter(row => row.id !== id));
      }).catch(writeError => this.log.error(`[submitted-inputs] rejection cleanup failed: ${writeError.code || writeError.message}`));
      throw error;
    }
    const turnId = String(method === 'turn/start' ? result?.turn?.id || result?.id || '' : result?.turnId || '');
    if (turnId) await this.exclusive(threadId, async () => {
      const receipts = await this.read(threadId), receipt = receipts.find(row => row.id === id);
      // A concurrent history read may already have seen the native echo.
      if (!receipt) return;
      receipt.turnId = turnId;
      receipt.accepted = method === 'turn/start' ? { turn: { ...result.turn, id: turnId, items: [] } } : { turnId };
      try { await this.write(threadId, receipts); }
      catch (error) {
        this.unsaved.set(threadId, receipts);
        this.log.error(`[submitted-inputs] accepted input persistence failed: ${error.code || error.message}`);
      }
    }).catch(error => this.log.error(`[submitted-inputs] accepted input receipt failed: ${error.code || error.message}`));
    // A failed receipt write must NEVER turn native success into a send error.
    return result;
  }
  async present(method, params, result) {
    const threadId = String(params?.threadId || '');
    if (!threadId || !['thread/read', 'thread/turns/list', 'thread/items/list'].includes(method)) return result;
    return this.exclusive(threadId, async () => {
      const receipts = await this.read(threadId);
      const turns = method === 'thread/read' ? result?.thread?.turns || result?.turns || [] : method === 'thread/turns/list' ? result?.data || [] : [];
      const items = method === 'thread/items/list' ? result?.data || [] : turns.flatMap(turn => turn.items || []);
      const echoed = new Set(items.map(row => row?.item || row).filter(item => item?.type === 'userMessage').map(clientId).filter(Boolean));
      const pending = receipts.filter(row => !echoed.has(row.id));
      if (pending.length !== receipts.length || this.unsaved.has(threadId)) {
        try { await this.write(threadId, pending); }
        catch (error) { this.log.error(`[submitted-inputs] history reconciliation failed: ${error.code || error.message}`); }
      }
      const decorate = turn => ({ ...turn, cwebSubmittedInputs: pending.filter(row => row.turnId === String(turn.id)).map(row => ({ clientUserMessageId: row.id, method: row.method, input: row.input, sentAt: row.sentAt })) });
      if (method === 'thread/turns/list') return { ...result, data: turns.map(decorate) };
      if (method === 'thread/read') return result?.thread ? { ...result, thread: { ...result.thread, turns: turns.map(decorate) } } : { ...result, turns: turns.map(decorate) };
      return result;
    });
  }
}
