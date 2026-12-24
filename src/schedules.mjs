import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { CronExpressionParser } from 'cron-parser';

const fault = (message, status = 400) => Object.assign(new Error(message), { status });
const terminal = new Set(['completed', 'failed', 'interrupted', 'cancelled', 'canceled', 'aborted', 'stopped']);
const UNCONFIRMED_TIMEOUT_RE = /(?:未收到进展，执行结果未确认|回执已过期，执行结果未确认)/;
function field(value, max, label) {
  if (typeof value !== 'string' || !value.trim() || value.length > max) throw fault('无效的' + label);
  return value.trim();
}

export function scheduleTargetThreadId(value) {
  if (value === undefined || value === null || value === '') return '';
  if (typeof value !== 'string' || value.length > 200 || !/^(?:(?:dots|muse|gemini):)?[A-Za-z0-9_-]+$/.test(value)) throw fault('无效的目标会话编号');
  return value;
}

function cronTime(cron, zone, now, previous = false) {
  const it = CronExpressionParser.parse(cron, { currentDate: now, tz: zone });
  return (previous ? it.prev() : it.next()).getTime();
}

export function previewCronSchedule(cron, zone, { count = 3, now = Date.now() } = {}) {
  const cleanCron = typeof cron === 'string' ? cron.trim() : '';
  const cleanZone = typeof zone === 'string' ? zone.trim() : '';
  if (!cleanZone) return { ok: false, error: '请输入 IANA 时区，例如 Asia/Hong_Kong', nextRuns: [] };
  try { new Intl.DateTimeFormat('en', { timeZone: cleanZone }); }
  catch { return { ok: false, error: '无效的 IANA 时区，例如 Asia/Hong_Kong', nextRuns: [] }; }
  if (!cleanCron || cleanCron.split(/\s+/).length !== 5 || !/^[0-9*/,\-\s]+$/.test(cleanCron)) {
    return { ok: false, error: 'Cron 需要五个数字字段（分 时 日 月 周）', nextRuns: [] };
  }
  try {
    const it = CronExpressionParser.parse(cleanCron, { currentDate: now, tz: cleanZone });
    const nextRuns = [];
    const n = Math.max(1, Math.min(5, Math.trunc(Number(count) || 3)));
    for (let i = 0; i < n; i++) nextRuns.push(it.next().getTime());
    return { ok: true, error: '', nextRuns };
  } catch {
    return { ok: false, error: 'Cron 表达式或执行日期无效', nextRuns: [] };
  }
}

function definition(input, now) {
  const name = field(input.name, 100, '任务名称');
  const prompt = field(input.prompt, 16000, '任务指令');
  const model = field(input.model, 200, '模型');
  const zone = field(input.zone, 80, '时区');
  try { new Intl.DateTimeFormat('en', { timeZone: zone }); }
  catch { throw fault('请输入有效的 IANA 时区，例如 Asia/Hong_Kong'); }
  if (input.kind === 'once') {
    const at = input.at;
    if (!Number.isSafeInteger(at) || at <= now || at > 8.64e15) throw fault('一次性任务需要未来的执行时间');
    return { name, prompt, model, zone, kind: 'once', at, cron: '', next: at };
  }
  if (input.kind !== 'cron') throw fault('请选择执行频率');
  const cron = field(input.cron, 120, 'Cron 表达式');
  if (cron.split(/\s+/).length !== 5 || !/^[0-9*/,\-\s]+$/.test(cron)) throw fault('Cron 需要五个数字字段（分、时、日、月、周）');
  try { return { name, prompt, model, zone, kind: 'cron', at: null, cron, next: cronTime(cron, zone, now) }; }
  catch { throw fault('Cron 表达式或执行日期无效'); }
}

// The slot and its next occurrence commit together, before any engine sees a prompt.
export class Schedules {
  constructor(file, { now = Date.now } = {}) {
    this.now = now;
    this.beforeAck = new Map();
    this.db = new DatabaseSync(file);
    this.db.exec(`PRAGMA busy_timeout=3000; PRAGMA foreign_keys=ON;
      CREATE TABLE IF NOT EXISTS jobs (
        id TEXT PRIMARY KEY, scope TEXT NOT NULL, project TEXT NOT NULL,
        name TEXT NOT NULL, prompt TEXT NOT NULL, model TEXT NOT NULL, zone TEXT NOT NULL,
        kind TEXT NOT NULL, at INTEGER, cron TEXT NOT NULL, next INTEGER, enabled INTEGER NOT NULL, rev INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS job_due ON jobs(enabled,next);
      CREATE TABLE IF NOT EXISTS executions (
        id TEXT PRIMARY KEY, job TEXT NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
        due INTEGER NOT NULL, started INTEGER NOT NULL, model TEXT NOT NULL, status TEXT NOT NULL, detail TEXT NOT NULL DEFAULT '',
        thread TEXT NOT NULL DEFAULT '', turn TEXT NOT NULL DEFAULT '', finished INTEGER);
      CREATE INDEX IF NOT EXISTS history ON executions(job,started DESC);
      CREATE INDEX IF NOT EXISTS run_thread ON executions(thread,turn);`);
    // Existing schedules keep their original fresh-conversation behavior.
    for (const table of ['jobs', 'executions']) {
      if (!this.db.prepare(`PRAGMA table_info(${table})`).all().some(column => column.name === 'targetThreadId'))
        this.db.exec(`ALTER TABLE ${table} ADD COLUMN targetThreadId TEXT NOT NULL DEFAULT ''`);
      if (!this.db.prepare(`PRAGMA table_info(${table})`).all().some(column => column.name === 'targetThreadTitle'))
        this.db.exec(`ALTER TABLE ${table} ADD COLUMN targetThreadTitle TEXT NOT NULL DEFAULT ''`);
    }
    if (!this.db.prepare('PRAGMA table_info(executions)').all().some(column=>column.name==='acknowledgedAt'))
      this.db.exec('ALTER TABLE executions ADD COLUMN acknowledgedAt INTEGER');
  }
  transaction(action) {
    this.db.exec('BEGIN IMMEDIATE');
    try { const result = action(); this.db.exec('COMMIT'); return result; }
    catch (e) { this.db.exec('ROLLBACK'); throw e; }
  }
  job(scope, id) {
    const row = this.db.prepare('SELECT * FROM jobs WHERE scope=? AND id=?').get(scope, id);
    if (!row) throw fault('找不到定时任务', 404);
    return row;
  }
  list(scope) {
    return this.db.prepare('SELECT * FROM jobs WHERE scope=? ORDER BY enabled DESC,next IS NULL,next,name').all(scope)
      .map(job => ({ ...job, last: this.history(scope, job.id, 1)[0] || null }));
  }
  renameTarget(scope, threadId, title) {
    const value = String(title || '').replace(/\s+/g,' ').trim().slice(0,160);
    if (!threadId || !value) return;
    this.db.prepare('UPDATE jobs SET targetThreadTitle=? WHERE scope=? AND targetThreadId=? AND targetThreadTitle<>?').run(value,scope,threadId,value);
  }
  history(scope, id, limit = 50) {
    return this.db.prepare('SELECT e.* FROM executions e JOIN jobs j ON e.job=j.id WHERE j.scope=? AND e.job=? ORDER BY e.started DESC,e.rowid DESC LIMIT ?').all(scope,id,limit);
  }
  save(scope, project, input, id = null, { enabled = true } = {}) {
    const createId = !id && input.requestId;
    if (createId && (typeof createId !== 'string' || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(createId))) throw fault('无效的请求编号');

    return this.transaction(() => {
      if (createId) {
        const old = this.db.prepare('SELECT * FROM jobs WHERE id=?').get(createId);
        if (old) {
          const d = definition(input,0);
          if (old.scope===scope && old.project===project && old.targetThreadId===scheduleTargetThreadId(input.targetThreadId) && ['name','prompt','model','zone','kind','at','cron'].every(k=>old[k]===d[k])) return old;
          throw fault('该请求编号已被使用',409);
        }
      }
      const d = definition(input,this.now());
      if (id) {
        const old = this.job(scope,id);
        this.checkRevision(old,input.rev);
        const target = Object.hasOwn(input,'targetThreadId') ? scheduleTargetThreadId(input.targetThreadId) : old.targetThreadId;
        const title = target ? String(input.targetThreadTitle ?? (target===old.targetThreadId ? old.targetThreadTitle : '')).slice(0,160) : '';
        this.db.prepare('UPDATE jobs SET name=?,prompt=?,model=?,zone=?,kind=?,at=?,cron=?,next=?,targetThreadId=?,targetThreadTitle=?,rev=rev+1 WHERE id=?')
          .run(d.name,d.prompt,d.model,d.zone,d.kind,d.at,d.cron,old.enabled ? d.next : null,target,title,id);
      } else {
        if (this.db.prepare('SELECT count(*) AS n FROM jobs').get().n >= 512 || this.db.prepare('SELECT count(*) AS n FROM jobs WHERE scope=?').get(scope).n >= 128) throw fault('定时任务数量已达上限',409);
        id = createId || randomUUID();
        const target = scheduleTargetThreadId(input.targetThreadId);
        this.db.prepare('INSERT INTO jobs(id,scope,project,name,prompt,model,zone,kind,at,cron,next,enabled,rev,targetThreadId,targetThreadTitle) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,1,?,?)').run(id,scope,project,d.name,d.prompt,d.model,d.zone,d.kind,d.at,d.cron,enabled ? d.next : null,Number(enabled),target,target ? String(input.targetThreadTitle || '').slice(0,160) : '');
      }
      return this.job(scope,id);
    });
  }
  checkRevision(job, rev) { if (job.rev !== rev) throw fault('任务已更新，请刷新后再操作',409); }
  change(scope,id,action,rev) {
    return this.transaction(() => {
      const job = this.job(scope,id);
      this.checkRevision(job,rev);
      if (action === 'delete') {
        if (this.active(id)) throw fault('请等待当前执行结束后删除',409);
        this.db.prepare('DELETE FROM jobs WHERE id=?').run(id);
        return;
      }
      if (!['resume','pause'].includes(action)) throw fault('无效的任务操作');
      const enabled = action === 'resume';
      const next = enabled ? definition(job,this.now()).next : null;
      // Explicit resume acknowledges the unknown delivery for future slots;
      // retain its history and never replay that already-consumed occurrence.
      if (enabled) this.db.prepare("UPDATE executions SET acknowledgedAt=? WHERE job=? AND status='unknown' AND acknowledgedAt IS NULL").run(this.now(),id);
      this.db.prepare('UPDATE jobs SET enabled=?,next=?,rev=rev+1 WHERE id=?').run(Number(enabled),next,id);
    });
  }
  active(id) {
    return this.db.prepare("SELECT 1 FROM executions WHERE job=? AND status IN ('starting','running') LIMIT 1").get(id);
  }
  failedAfterTimeout({ id, thread, turn, updatedAt }, { model, timeoutMs }) {
    if (!id || !thread || !turn || !model || !(timeoutMs > 0) || !Number.isFinite(updatedAt)) return false;
    return !!this.db.prepare(`SELECT 1 FROM executions WHERE id=? AND thread=? AND turn=? AND model=?
      AND status='failed' AND finished-started >= ? AND ? BETWEEN started AND finished`)
      .get(id, thread, turn, model, timeoutMs, updatedAt);
  }
  activeThread(scope, threadId) {
    if (!threadId) return null;
    return this.db.prepare(`SELECT e.id,e.status FROM executions e JOIN jobs j ON j.id=e.job
      WHERE j.scope=? AND (e.targetThreadId=? OR e.thread=?) AND (e.status IN ('starting','running') OR (e.status='unknown' AND e.acknowledgedAt IS NULL)) LIMIT 1`).get(scope,threadId,threadId);
  }
  claim() {
    return this.transaction(() => {
      const now = this.now();
      const job = this.db.prepare('SELECT * FROM jobs WHERE enabled=1 AND next<=? ORDER BY next,id LIMIT 1').get(now);
      if (!job) return null;
      const next = job.cron ? cronTime(job.cron,job.zone,now) : null;
      const due = job.cron && now-job.next >= 60000 ? Math.max(job.next,cronTime(job.cron,job.zone,now+1,true)) : job.next;
      this.db.prepare('UPDATE jobs SET next=?,enabled=?,rev=rev+? WHERE id=?').run(next,Number(next!==null),Number(next===null),job.id);
      const id = randomUUID(), overlap = Boolean(this.active(job.id) || this.activeThread(job.scope,job.targetThreadId));
      const detail = overlap ? (job.targetThreadId ? '目标会话已有运行中或投递待确认的定时任务，本次已跳过。' : '上次任务尚未结束，本次已跳过。') : '';
      this.db.prepare('INSERT INTO executions(id,job,due,started,model,status,detail,finished,targetThreadId,thread,targetThreadTitle) VALUES(?,?,?,?,?,?,?,?,?,?,?)')
        .run(id,job.id,due,now,job.model,overlap?'skipped':'starting',detail,overlap?now:null,job.targetThreadId,job.targetThreadId,job.targetThreadTitle);
      this.db.prepare("DELETE FROM executions WHERE job=? AND finished IS NOT NULL AND status<>'unknown' AND id NOT IN (SELECT id FROM executions WHERE job=? ORDER BY started DESC,rowid DESC LIMIT 50)").run(job.id,job.id);
      return { id, job, overlap };
    });
  }
  triggerNow(scope, jobId, rev = null) {
    return this.transaction(() => {
      const job = this.job(scope, jobId);
      if (rev !== null && rev !== undefined) this.checkRevision(job, rev);
      const now = this.now();
      const overlap = Boolean(this.active(job.id) || this.activeThread(job.scope, job.targetThreadId));
      if (overlap) {
        throw fault(job.targetThreadId ? '目标会话已有运行中或待核对的任务，请等待当前执行完成。' : '该任务正在执行中，请勿重复触发。', 409);
      }
      const id = randomUUID();
      this.db.prepare('INSERT INTO executions(id,job,due,started,model,status,detail,finished,targetThreadId,thread,targetThreadTitle) VALUES(?,?,?,?,?,?,?,?,?,?,?)')
        .run(id, job.id, now, now, job.model, 'starting', '', null, job.targetThreadId, job.targetThreadId, job.targetThreadTitle);
      this.db.prepare("DELETE FROM executions WHERE job=? AND finished IS NOT NULL AND status<>'unknown' AND id NOT IN (SELECT id FROM executions WHERE job=? ORDER BY started DESC,rowid DESC LIMIT 50)").run(job.id, job.id);
      return { id, job, overlap: false };
    });
  }
  attach(id, thread) { this.db.prepare("UPDATE executions SET thread=? WHERE id=? AND status='starting'").run(thread,id); }
  accepted(id, turn) {
    this.db.prepare("UPDATE executions SET turn=?,status='running' WHERE id=? AND status='starting'").run(turn,id);
    const early = this.beforeAck.get(id)?.get(turn);
    this.beforeAck.delete(id);
    if (early) this.finish(id,early.status,early.detail);
  }
  finish(id, status, detail = '') {
    this.beforeAck.delete(id);
    this.db.prepare("UPDATE executions SET status=?,detail=?,finished=? WHERE id=? AND status IN ('starting','running','unknown')")
      .run(status,String(detail).slice(0,500),this.now(),id);
  }
  uncertain(run, detail) {
    this.transaction(() => {
      this.finish(run.id,'unknown',detail);
      this.db.prepare("UPDATE jobs SET enabled=0,next=NULL,rev=rev+1 WHERE id=? AND EXISTS(SELECT 1 FROM executions WHERE id=? AND status='unknown')").run(run.job,run.id);
    });
  }
  recoverStarting() {
    for (const run of this.db.prepare("SELECT id,job FROM executions WHERE status='starting'").all())
      this.uncertain(run,'网关在派发期间重启，请核对会话后恢复计划。');
  }
  observe(scope, message) {
    const { method, params = {} } = message || {};
    if (!/^turn\/(started|completed|failed|interrupted|cancelled|canceled|stopped|aborted)$/.test(method)) return;
    const t = params.turn || {}, turn = t.id || params.turnId;
    if (!params.threadId || !turn || t.isAuthFlowTurn || params.isAuthFlowTurn || params.willRetry || t.willRetry || (t.rootTurnId && t.rootTurnId !== turn)) return;
    if (method === 'turn/started') return;
    const nativeStatus = t.status || params.status || method.slice(5);
    if (!terminal.has(nativeStatus)) return;
    const status = nativeStatus === 'completed' || nativeStatus === 'failed' ? nativeStatus : 'interrupted';
    const detail = t.error?.message || params.error?.message || '';
    const run = this.db.prepare(`SELECT e.id,e.turn,e.status FROM executions e JOIN jobs j ON j.id=e.job
      WHERE j.scope=? AND e.thread=? AND (e.turn=? OR (e.turn='' AND e.status='starting'))
      AND e.status IN ('starting','running','unknown')`).get(scope,params.threadId,turn);
    if (!run) return;
    if (run.turn === turn) return this.finish(run.id,status,detail);
    // An official completion can precede the RPC response. A user can also
    // open the new thread immediately. Only the returned turn ID may settle it.
    const pending = this.beforeAck.get(run.id) || new Map();
    if (pending.size >= 8) pending.delete(pending.keys().next().value);
    pending.set(turn,{status,detail:String(detail).slice(0,500)});
    this.beforeAck.set(run.id,pending);
  }
  observeTurn(thread, turn, status, detail = '') {
    if (!thread || !turn || !terminal.has(status)) return false;
    const normalized = status === 'completed' || status === 'failed' ? status : 'interrupted';
    const run = this.db.prepare(`SELECT id,turn,status FROM executions
      WHERE thread=? AND (turn=? OR (turn='' AND status='starting'))
      AND status IN ('starting','running','unknown') ORDER BY turn <> '' DESC LIMIT 1`).get(thread, turn);
    // A late completion belongs to its exact timed-out turn, even when the
    // next execution on this thread is still waiting for its own turn ID.
    if (!run?.turn) {
      if (normalized === 'completed') {
        const timedOut = this.db.prepare(`SELECT id,detail FROM executions
          WHERE thread=? AND turn=? AND status='failed'
          ORDER BY started DESC, rowid DESC LIMIT 1`).get(thread, turn);
        if (timedOut && UNCONFIRMED_TIMEOUT_RE.test(String(timedOut.detail || ''))) {
          const finalDetail = String(detail || '').trim() || '延迟回执已送达';
          this.db.prepare(`UPDATE executions SET status='completed',detail=?,finished=? WHERE id=? AND status='failed'`)
            .run(finalDetail.slice(0, 500), this.now(), timedOut.id);
          return true;
        }
      }
      if (!run) return false;
    }
    if (run.turn === turn) {
      this.finish(run.id, normalized, detail);
      return true;
    }
    const pending = this.beforeAck.get(run.id) || new Map();
    if (pending.size >= 8) pending.delete(pending.keys().next().value);
    pending.set(turn, { status: normalized, detail: String(detail).slice(0, 500) });
    this.beforeAck.set(run.id, pending);
    return true;
  }
  recovering() {
    return this.db.prepare("SELECT e.*,j.scope,j.project FROM executions e JOIN jobs j ON j.id=e.job WHERE e.status='running' ORDER BY e.started").all();
  }
  pauseScope(scope) {
    if (scope) this.db.prepare('UPDATE jobs SET enabled=0,next=NULL,rev=rev+1 WHERE scope=? AND enabled=1').run(scope);
  }
  scopeStorage(scope, threadIds = null) {
    let bytes = 0, jobs = 0, active = 0;
    const ids = threadIds ? [...new Set([...threadIds].filter(Boolean))] : [];
    if (!scope && !ids.length) return { bytes, jobs, active };
    const matched = [];
    const seen = new Set();
    if (scope) {
      for (const job of this.db.prepare('SELECT * FROM jobs WHERE scope=?').all(scope)) {
        seen.add(job.id);
        matched.push(job);
      }
    }
    if (ids.length) {
      const encoded = JSON.stringify(ids);
      for (const job of this.db.prepare("SELECT * FROM jobs WHERE targetThreadId <> '' AND targetThreadId IN (SELECT value FROM json_each(?))").all(encoded)) {
        if (!seen.has(job.id)) {
          seen.add(job.id);
          matched.push(job);
        }
      }
    }
    for (const job of matched) {
      bytes += Buffer.byteLength(JSON.stringify(job));
      jobs++;
      if (this.active(job.id)) active++;
    }
    if (matched.length) {
      const jobIds = JSON.stringify(matched.map((job) => job.id));
      for (const run of this.db.prepare('SELECT * FROM executions WHERE job IN (SELECT value FROM json_each(?))').iterate(jobIds)) {
        bytes += Buffer.byteLength(JSON.stringify(run));
      }
    }
    return { bytes, jobs, active };
  }
  removeScope(scope, threadIds = null) {
    const ids = threadIds ? [...new Set([...threadIds].filter(Boolean))] : [];
    if (!scope && !ids.length) return;
    this.transaction(() => {
      if (scope) this.db.prepare('DELETE FROM jobs WHERE scope=?').run(scope);
      if (ids.length) {
        this.db.prepare("DELETE FROM jobs WHERE targetThreadId <> '' AND targetThreadId IN (SELECT value FROM json_each(?))").run(JSON.stringify(ids));
      }
    });
  }
  pruneExecutions({ keepPerJob = 50, minKeepPerJob = 5, maxAgeMs = 90 * 86_400 * 1000, now = this.now() } = {}) {
    const keepLimit = Math.max(1, Math.trunc(Number(keepPerJob) || 50));
    const minKeep = Math.max(1, Math.min(keepLimit, Math.trunc(Number(minKeepPerJob) || 5)));
    const ageMs = Math.max(86_400 * 1000, Number(maxAgeMs) || 90 * 86_400 * 1000);
    const cutoff = now - ageMs;
    return this.transaction(() => {
      let deleted = 0;
      const jobs = this.db.prepare('SELECT id FROM jobs').all();
      const trimCount = this.db.prepare(`DELETE FROM executions
        WHERE job=? AND finished IS NOT NULL AND NOT (status='unknown' AND acknowledgedAt IS NULL)
          AND id NOT IN (SELECT id FROM executions WHERE job=? ORDER BY started DESC,rowid DESC LIMIT ?)`);
      const trimAge = this.db.prepare(`DELETE FROM executions
        WHERE job=? AND finished IS NOT NULL AND finished < ? AND NOT (status='unknown' AND acknowledgedAt IS NULL)
          AND id NOT IN (SELECT id FROM executions WHERE job=? ORDER BY started DESC,rowid DESC LIMIT ?)`);
      for (const row of jobs) {
        deleted += Number(trimCount.run(row.id, row.id, keepLimit)?.changes || 0);
        deleted += Number(trimAge.run(row.id, cutoff, row.id, minKeep)?.changes || 0);
      }
      return deleted;
    });
  }
  close() { this.db.close(); }
}
