import { approvalDestination } from './companions/approval.mjs';
import { createHash } from 'node:crypto';
import { PushStore, PUSH_TTL, pushLocation } from './push-store.mjs';
import { sendBrowserPush } from './push-transport.mjs';

export class PushService {
  constructor({ directory, origin, remote = null, recover = null, store, send = sendBrowserPush, log = console.error }) {
    this.store = store || new PushStore(directory);
    this.origin = origin;
    this.remote = remote;
    this.recover = recover;
    this.send = send;
    this.log = log;
    this.listeners = new Set();
    this.approvalChecks = new Map();
    this.errors = new Map();
    this.nextRemote = 0;
    this.nextRecovery = 0;
    this.nextPrune = 0;
    this.recoveryCursor = 0;
  }
  report(area, error) {
    const now = Date.now();
    if ((this.errors.get(area) || 0) < now-60_000) {
      this.log(`[task-notifications] ${area}: ${error?.code || error?.statusCode || 'unavailable'}`);
      this.errors.set(area, now);
    }
  }
  protect(fn) { try { return fn(); } catch (error) { this.report('storage', error); return null; } }
  watch(...args) { this.protect(() => this.store.watch(...args)); }
  observe(message, scope, name) {
    const event = this.protect(() => this.store.observe(message,scope,name));
    if (event) this.announce(event);
  }
  observeRequest(message, scope, name, beforePush) {
    const event = this.protect(() => this.store.observeRequest(message, scope, name));
    if (event && beforePush) {
      this.approvalChecks.set(event.id, beforePush);
      if (this.approvalChecks.size > 128) this.approvalChecks.delete(this.approvalChecks.keys().next().value);
    }
    if (event) this.announce(event);
  }
  resolveRequest(message, scope) {
    return Boolean(this.protect(() => this.store.resolveRequest(message, scope)));
  }
  announce(event) {
    for (const listener of this.listeners) {
      try { listener({ id:event.id, scope:event.scope, thread:event.thread }); } catch { this.listeners.delete(listener); }
    }
  }
  listen(listener) {
    if (this.listeners.size >= 256) throw Object.assign(new Error('Too many notification connections'),{status:429});
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
  start() {
    this.timer = setInterval(() => { void this.tick(); }, 500);
    this.timer.unref?.();
  }
  async tick() {
    if (this.closed || this.task) return;
    this.task = this.work().catch(error => this.report('worker',error));
    try { await this.task; } finally { this.task = null; }
  }
  async work() {
    const now = this.store.now();
    if (now >= this.nextPrune) { this.store.prune(); this.nextPrune = now+60*60*1000; }
    // Network recovery and remote polling never delay delivery or foreground ACKs.
    if (this.remote && this.store.count() && now >= this.nextRemote && !this.remoteTask) {
      this.nextRemote = now+5000;
      this.remoteTask = this.pollRemote().catch(e=>this.report('remote',e)).finally(()=>{this.remoteTask=null;});
    }
    if (this.recover && now >= this.nextRecovery && !this.recoveryTask) {
      this.nextRecovery = now+20_000;
      const runs=this.store.active();
      if(this.recoveryCursor>=runs.length)this.recoveryCursor=0;
      const batch=runs.slice(this.recoveryCursor,this.recoveryCursor+4);this.recoveryCursor+=batch.length;
      this.recoveryTask = this.recover(batch).catch(e=>this.report('recovery',e)).finally(()=>{this.recoveryTask=null;});
    }
    const checks = new Map();
    const deliveries = await Promise.allSettled(this.store.next().map(async row => {
      const check = this.approvalChecks.get(row.event);
      if (check) {
        // All devices share a read-only check. Claim after it so concurrent
        // acknowledgement or resolution can still cancel this delivery.
        if (!checks.has(row.event)) checks.set(row.event, Promise.resolve().then(check).catch(() => true));
        if (await checks.get(row.event) === false) {
          this.store.cancelApproval(row.event);
          return;
        }
      }
      return this.deliver(row);
    }));
    // Retries and devices outside this batch still need a fresh page check.
    for (const id of checks.keys()) if (!this.store.hasPending(id)) this.approvalChecks.delete(id);
    for (const result of deliveries) if (result.status==='rejected') this.report('delivery-worker',result.reason);
  }
  async pollRemote() {
    const saved = this.store.get('remoteCursor');
    const result = await this.remote.requestBackend('/api/push/stream?after='+encodeURIComponent(saved?.cursor ?? 0)+'&since='+this.store.firstDeviceAt(), {timeoutMs:10_000});
    if (!Array.isArray(result?.events) || !Number.isSafeInteger(result.cursor) || result.cursor<0) throw new Error('Invalid remote notification stream');
    for (const e of result.events) {
      if (!e.scope || typeof e.id !== 'string' || !e.thread || !e.turn || typeof e.name !== 'string') continue;
      if (e.status === 'resolved' && e.id.startsWith('resolved:')) {
        this.store.cancelApproval(createHash('sha256').update('remote:'+e.id.slice(9)).digest('base64url'));
        continue;
      }
      const id = createHash('sha256').update('remote:'+e.id).digest('base64url');
      const event = this.store.record({...e,id});
      if (event) this.announce(event);
    }
    this.store.set('remoteCursor',{cursor:result.cursor});
  }
  async deliver(row) {
    const now = this.store.now();
    if (!this.store.claim(row.event,row.device)) return;
    if (row.created < now-PUSH_TTL) { this.store.result(row.event,row.device,'expired'); return; }
    const turnStr = String(row.turn || '');
    const body = approvalDestination(turnStr) ? '打开 OWeb 会话查看当前请求' : row.status === 'completed'
      ? (turnStr.startsWith('colab:ready:')
        ? '抢卡成功并已就绪，点击即可开始对话'
        : (turnStr.startsWith('proactive:') ? '发来一条新消息，点击查看' : '本轮已完成'))
      : row.status === 'failed'
        ? (turnStr.startsWith('colab:failed:') ? '本轮蹲卡未抢到可用显卡（0 扣费），点击查看详情' : '执行失败')
        : row.status === 'approval' ? '等待你审核确认' : '任务通知已连接';
    const payload = {title:row.name,body,
      tag:row.event, url:pushLocation(row.scope,row.thread,row.turn),
      receipt:{event:row.event,device:row.device,token:this.store.receiptToken(row.event,row.device)}};
    try {
      const keys = this.store.keys();
      await this.send(JSON.parse(row.subscription),payload,{vapidDetails:{subject:this.origin,...keys},ttl:(row.created+PUSH_TTL-now)/1000,topic:row.event.slice(0,32)});
      this.store.result(row.event,row.device,'sent');
    } catch (error) {
      const status = Number(error?.statusCode || 0);
      if ([404,410].includes(status)) this.store.remove(row.device);
      else if ((status && status < 500 && ![408,429].includes(status)) || row.attempts >= 5) {
        this.store.result(row.event,row.device,'failed',String(status||'transport'));
        this.report('delivery',error);
      } else this.store.result(row.event,row.device,'pending',String(status||'transport'),now+Math.min(60*60*1000,10_000*4**row.attempts));
    }
  }
  async close() {
    this.closed=true; clearInterval(this.timer);
    await Promise.allSettled([this.task,this.remoteTask,this.recoveryTask]);
    this.listeners.clear(); this.store.close();
  }
}
