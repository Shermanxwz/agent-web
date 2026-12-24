import { approvalDestination } from './companions/approval.mjs';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createHash, createHmac, timingSafeEqual, randomUUID } from 'node:crypto';
import { generateVAPIDKeys } from 'web-push';
import { validateSubscription } from './push-transport.mjs';

export const PUSH_TTL = 24 * 60 * 60 * 1000;
export const PUSH_RETENTION = 7 * PUSH_TTL;
const hash = value => createHash('sha256').update(value).digest('base64url');
export const pushDeviceId = endpoint => hash(String(endpoint));
export function pushLocation(scope, thread, turn = '') {
  const destination = approvalDestination(turn);
  // Open the owning OWeb conversation. The user can review the live request
  // there; old, threadless reminders still have the dedicated landing page.
  if (destination && !thread) return '/companion-approval.html#' + destination;
  const query = new URLSearchParams();
  if (scope) query.set('collection', scope);
  if (thread) query.set('notificationThread', thread);
  return '/' + (query.size ? '?' + query : '');
}
export function terminalPushStatus(message) {
  const p = message?.params || {}, t = p.turn || {};
  if (t.isAuthFlowTurn || p.isAuthFlowTurn || p.willRetry || t.willRetry || (t.rootTurnId && t.rootTurnId !== t.id)) return null;
  if (!['turn/completed', 'turn/failed'].includes(message?.method)) return null;
  const status = String(t.status || p.status || (message.method === 'turn/failed' ? 'failed' : '')).toLowerCase();
  return ['completed', 'success', 'succeeded'].includes(status) ? 'completed' : ['failed', 'error'].includes(status) ? 'failed' : null;
}
const INTERACTIVE_SERVER_REQUEST_METHODS = new Set([
  'item/commandExecution/requestApproval',
  'item/fileChange/requestApproval',
  'item/permissions/requestApproval',
  'item/tool/requestUserInput',
  'mcpServer/elicitation/request',
  'applyPatchApproval',
  'execCommandApproval',
]);
export function approvalPushStatus(message) {
  return INTERACTIVE_SERVER_REQUEST_METHODS.has(String(message?.method || '')) ? 'approval' : null;
}

export class PushStore {
  constructor(directory, { now = Date.now } = {}) {
    this.now = now;
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
    const file = path.join(directory, 'task-notifications.sqlite');
    if (!fs.existsSync(file)) fs.closeSync(fs.openSync(file, 'wx', 0o600));
    this.db = new DatabaseSync(file);
    this.db.exec(`PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=3000;
      CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS devices (id TEXT PRIMARY KEY, subscription TEXT NOT NULL, created INTEGER NOT NULL, updated INTEGER NOT NULL, tested INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE IF NOT EXISTS watched (scope TEXT NOT NULL, thread TEXT NOT NULL, name TEXT NOT NULL, engine TEXT NOT NULL, updated INTEGER NOT NULL, PRIMARY KEY(scope,thread));
      CREATE TABLE IF NOT EXISTS runs (scope TEXT NOT NULL, thread TEXT NOT NULL, turn TEXT NOT NULL, started INTEGER NOT NULL, engine TEXT NOT NULL DEFAULT '', PRIMARY KEY(scope,thread,turn));
      CREATE TABLE IF NOT EXISTS events (seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT UNIQUE NOT NULL, scope TEXT NOT NULL, thread TEXT NOT NULL, turn TEXT NOT NULL, name TEXT NOT NULL, status TEXT NOT NULL, created INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS deliveries (event TEXT NOT NULL REFERENCES events(id) ON DELETE CASCADE, device TEXT NOT NULL REFERENCES devices(id) ON DELETE CASCADE, state TEXT NOT NULL, due INTEGER NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, error TEXT, PRIMARY KEY(event,device));
      CREATE TABLE IF NOT EXISTS receipts (event TEXT NOT NULL, device TEXT NOT NULL, phase TEXT NOT NULL, created INTEGER NOT NULL, PRIMARY KEY(event,device), FOREIGN KEY(event,device) REFERENCES deliveries(event,device) ON DELETE CASCADE);
      CREATE INDEX IF NOT EXISTS push_due ON deliveries(state,due);`);
    if (!this.db.prepare('PRAGMA table_info(runs)').all().some(col => col.name === 'engine')) {
      this.db.exec("ALTER TABLE runs ADD COLUMN engine TEXT NOT NULL DEFAULT ''");
    }
    this.db.exec("UPDATE deliveries SET state='pending' WHERE state='sending'");
    this.prune();
  }
  transaction(fn) { this.db.exec('BEGIN IMMEDIATE'); try { const result = fn(); this.db.exec('COMMIT'); return result; } catch (e) { this.db.exec('ROLLBACK'); throw e; } }
  get(key) { const value = this.db.prepare('SELECT value FROM meta WHERE key=?').get(key)?.value; return value === undefined ? null : JSON.parse(value); }
  set(key, value) { this.db.prepare('INSERT OR REPLACE INTO meta VALUES (?,?)').run(key, JSON.stringify(value)); }
  keys() { let keys = this.get('vapid'); if (!keys) { keys = generateVAPIDKeys(); this.set('vapid', keys); } return keys; }
  count() { return this.db.prepare('SELECT count(*) AS n FROM devices').get().n; }
  firstDeviceAt() { return this.db.prepare('SELECT min(created) AS n FROM devices').get().n ?? this.now(); }
  device(id) { return this.db.prepare('SELECT * FROM devices WHERE id=?').get(String(id || '')); }
  subscribe(raw) {
    const subscription = validateSubscription(raw), id = pushDeviceId(subscription.endpoint), now = this.now();
    if (!this.device(id) && this.count() >= 128) throw Object.assign(new Error('Device limit reached'), { status: 409 });
    this.db.prepare('INSERT INTO devices(id,subscription,created,updated) VALUES(?,?,?,?) ON CONFLICT(id) DO UPDATE SET subscription=excluded.subscription,updated=excluded.updated').run(id, JSON.stringify(subscription), now, now);
    return id;
  }
  remove(id) { this.db.prepare('DELETE FROM devices WHERE id=?').run(String(id || '')); }
  threadBytes(scope, ids) {
    // Device subscriptions and VAPID keys belong to the account.
    if (!ids.size) return 0;
    const params = [scope, JSON.stringify([...ids])];
    const match = "scope IN ('', ?) AND thread IN (SELECT value FROM json_each(?))";
    let bytes = 0;
    const measure = sql => {
      for (const row of this.db.prepare(sql).iterate(...params)) bytes += Buffer.byteLength(JSON.stringify(row));
    };
    for (const table of ['watched', 'runs', 'events']) measure('SELECT * FROM ' + table + ' WHERE ' + match);
    for (const table of ['receipts', 'deliveries']) measure('SELECT * FROM ' + table + ' WHERE event IN (SELECT id FROM events WHERE ' + match + ')');
    return bytes;
  }
  removeThreads(scope, ids) {
    if (!ids.size) return;
    this.transaction(() => {
      const encoded = JSON.stringify([...ids]);
      for (const table of ['watched', 'runs', 'events']) {
        this.db.prepare("DELETE FROM " + table + " WHERE scope IN ('', ?) AND thread IN (SELECT value FROM json_each(?))").run(scope, encoded);
      }
    });
  }
  watch(scope, thread, name = '', engine = '') {
    if (!thread || String(thread).length > 200 || String(scope).length > 200) return;
    this.db.prepare(`INSERT INTO watched VALUES(?,?,?,?,?) ON CONFLICT(scope,thread) DO UPDATE SET name=CASE WHEN excluded.name<>'' THEN excluded.name ELSE watched.name END, engine=CASE WHEN excluded.engine<>'' THEN excluded.engine ELSE watched.engine END, updated=excluded.updated`).run(scope, thread, name.slice(0,80), engine, this.now());
  }
  observe(message, scope = '', name = '') {
    if (!/^turn\/(?:started|completed|failed|interrupted|aborted|cancelled|canceled|stopped)$/.test(message?.method || '')) return null;
    const p = message?.params || {}, t = p.turn || {}, thread = String(p.threadId || ''), turn = String(t.id || p.turnId || '');
    const known = this.db.prepare('SELECT name, engine FROM watched WHERE scope=? AND thread=?').get(scope,thread);
    if (!thread || !turn || !known) return null;
    if (message.method === 'turn/started') {
      const eventId=hash(JSON.stringify(['local',scope,thread,turn]));
      if(this.db.prepare('SELECT 1 FROM events WHERE id=?').get(eventId))return null;
      this.db.prepare('INSERT OR IGNORE INTO runs(scope,thread,turn,started,engine) VALUES(?,?,?,?,?)').run(scope,thread,turn,this.now(),known.engine||'');
      return null;
    }
    const status = terminalPushStatus(message);
    if (!status && !/^turn\/(?:completed|failed|interrupted|aborted|cancelled|canceled|stopped)$/.test(message.method)) return null;
    this.db.prepare('DELETE FROM runs WHERE scope=? AND thread=? AND turn=?').run(scope,thread,turn);
    if (!status) return null;
    return this.record({ id: hash(JSON.stringify(['local',scope,thread,turn])), scope, thread, turn, name: name || known?.name || 'Codex Web', status, created: this.now() });
  }
  observeRequest(message, scope = '', name = '') {
    const status = approvalPushStatus(message);
    if (!status) return null;
    const p = message?.params || {};
    const thread = String(p.threadId || p.conversationId || '');
    const reqId = message?.id !== undefined && message?.id !== null ? String(message.id) : '';
    if (!thread || !reqId) return null;
    const known = this.db.prepare('SELECT name FROM watched WHERE scope=? AND thread=?').get(scope, thread);
    if (!known) return null;
    const turn = String(p.turnId || p.turn?.id || `req:${reqId}`);
    return this.record({
      id: hash(JSON.stringify(['local', 'request', scope, thread, turn, reqId])),
      scope,
      thread,
      turn: reqId.startsWith('ext-comp-hint-') && approvalDestination(p.companionApproval?.ref)
        ? p.companionApproval.ref : turn,
      name: name || known.name || 'Codex Web',
      status,
      created: this.now(),
    });
  }
  resolveRequest(message, scope = '') {
    const p = message?.params || {};
    const thread = String(p.threadId || p.conversationId || '');
    const reqId = message?.id !== undefined && message?.id !== null ? String(message.id) : '';
    if (!thread || !reqId) return false;
    const turn = String(p.turnId || p.turn?.id || `req:${reqId}`);
    const id = hash(JSON.stringify(['local', 'request', scope, thread, turn, reqId]));
    return this.cancelApproval(id);
  }
  cancelApproval(id) {
    // A remote collection may have no local devices. Advance its stream even
    // when there is no local delivery to cancel, so an earlier poll is retired.
    return this.transaction(() => {
      const changed = this.db.prepare("UPDATE deliveries SET state='seen' WHERE event=? AND state IN ('pending','sending')").run(id).changes;
      this.db.prepare(`INSERT OR IGNORE INTO events(id,scope,thread,turn,name,status,created)
        SELECT 'resolved:'||id,scope,thread,turn,'','resolved',? FROM events
        WHERE id=? AND status='approval' AND scope<>''`).run(this.now(),id);
      return changed > 0;
    });
  }
  record(event, { onlyDevice = null, immediate = false } = {}) {
    const now = this.now();
    if (!['completed','failed','approval','test'].includes(event.status) || !Number.isFinite(event.created) || event.created < now-PUSH_TTL || event.created > now+60_000) return null;
    return this.transaction(() => {
      const inserted = this.db.prepare('INSERT OR IGNORE INTO events(id,scope,thread,turn,name,status,created) VALUES(?,?,?,?,?,?,?)').run(event.id,event.scope,event.thread,event.turn,String(event.name).slice(0,80),event.status,event.created);
      if (!inserted.changes) return null;
      for (const device of this.db.prepare('SELECT id FROM devices WHERE created<=?').all(event.created)) {
        if (onlyDevice && device.id !== onlyDevice) continue;
        this.db.prepare("INSERT INTO deliveries(event,device,state,due) VALUES(?,?,'pending',?)").run(event.id,device.id,now+(immediate?0:2000));
      }
      return { ...event, url: pushLocation(event.scope,event.thread,event.turn) };
    });
  }
  acknowledge(id, device) { return this.db.prepare("UPDATE deliveries SET state='seen' WHERE event=? AND device=? AND state='pending' AND attempts=0 AND due>=?").run(id,device,this.now()).changes > 0; }
  pendingCandidates(device) {
    return this.db.prepare("SELECT e.id,e.scope,e.thread FROM deliveries d JOIN events e ON e.id=d.event WHERE d.device=? AND d.state='pending' AND d.attempts=0 AND d.due>=? LIMIT 32").all(device,this.now());
  }
  next() {
    return this.db.prepare("SELECT d.*,e.scope,e.thread,e.turn,e.name,e.status,e.created,s.subscription FROM deliveries d JOIN events e ON e.id=d.event JOIN devices s ON s.id=d.device WHERE d.state='pending' AND d.due<=? ORDER BY d.due LIMIT 8").all(this.now());
  }
  hasPending(event) { return !!this.db.prepare("SELECT 1 FROM deliveries WHERE event=? AND state='pending' LIMIT 1").get(event); }
  claim(event,device) { return this.db.prepare("UPDATE deliveries SET state='sending',attempts=attempts+1 WHERE event=? AND device=? AND state='pending'").run(event,device).changes>0; }
  result(event,device,state,error='',due=this.now()) {
    // An in-flight push may have been accepted just before resolution. Keep
    // that receipt, but never turn a cancelled delivery back into a retry.
    this.db.prepare("UPDATE deliveries SET state=?,error=?,due=? WHERE event=? AND device=? AND (state='sending' OR ?='sent')")
      .run(state,error,due,event,device,state);
  }
  receiptToken(event,device) { return createHmac('sha256',this.keys().privateKey).update(JSON.stringify(['receipt',event,device])).digest('base64url'); }
  receipt({event,device,token,phase} = {}) {
    if (![event,device,token].every(v=>typeof v==='string' && v.length<=128) || !['received','shown','failed'].includes(phase)) return false;
    const expected=Buffer.from(this.receiptToken(event,device)),actual=Buffer.from(token);
    if(actual.length!==expected.length || !timingSafeEqual(actual,expected))return false;
    if(!this.db.prepare('SELECT 1 FROM deliveries d JOIN events e ON e.id=d.event WHERE d.event=? AND d.device=? AND d.attempts>0 AND e.created>=?').get(event,device,this.now()-PUSH_TTL))return false;
    // An early receive ACK arriving after showNotification resolves must not
    // downgrade the later result. Receipts do not change delivery retry state.
    this.db.prepare(`INSERT INTO receipts VALUES(?,?,?,?) ON CONFLICT(event,device) DO UPDATE SET phase=excluded.phase,created=excluded.created WHERE receipts.phase='received'`).run(event,device,phase,this.now());
    return true;
  }
  lastTest(device) {
    return this.db.prepare(`SELECT e.id,e.created,d.state,d.attempts,r.phase AS receipt,r.created AS receivedAt FROM events e JOIN deliveries d ON d.event=e.id LEFT JOIN receipts r ON r.event=d.event AND r.device=d.device WHERE d.device=? AND e.status='test' ORDER BY e.seq DESC LIMIT 1`).get(String(device||'')) || null;
  }
  test(id) {
    const d = this.device(id); if (!d) throw Object.assign(new Error('Enable notifications on this device first'),{status:404});
    if (d.tested > this.now()-30_000) throw Object.assign(new Error('Please wait before testing again'),{status:429});
    this.db.prepare('UPDATE devices SET tested=? WHERE id=?').run(this.now(),id);
    return this.record({id:randomUUID(),scope:'',thread:'',turn:'',name:'Codex Web',status:'test',created:this.now()},{onlyDevice:id,immediate:true});
  }
  stream(after, since = 0) {
    const tail = this.db.prepare('SELECT coalesce(max(seq),0) AS n FROM events').get().n;
    if (after === 'tail') return { cursor:tail, events:[] };
    const rows = this.db.prepare(`SELECT * FROM events e WHERE seq>? AND created>=? AND status<>'test'
      AND (status<>'approval' OR NOT EXISTS (SELECT 1 FROM events WHERE id='resolved:'||e.id))
      ORDER BY seq LIMIT 100`).all(Math.max(0,Number(after)||0),Math.max(0,Number(since)||0));
    return { cursor: rows.at(-1)?.seq ?? tail, events:rows };
  }
  active() { return this.db.prepare("SELECT r.scope,r.thread,r.turn,r.started,CASE WHEN r.engine<>'' THEN r.engine ELSE w.engine END AS engine,w.name FROM runs r JOIN watched w ON r.scope=w.scope AND r.thread=w.thread ORDER BY r.started LIMIT 128").all(); }
  prune() {
    const now = this.now();
    this.db.prepare("UPDATE deliveries SET state='expired' WHERE state IN ('pending','sending') AND event IN(SELECT id FROM events WHERE created<?)").run(now-PUSH_TTL);
    this.db.prepare('DELETE FROM events WHERE created<?').run(now-PUSH_RETENTION);
    this.db.prepare('DELETE FROM runs WHERE started<?').run(now-PUSH_RETENTION);
    this.db.prepare('DELETE FROM watched WHERE updated<? AND NOT EXISTS(SELECT 1 FROM runs r WHERE r.scope=watched.scope AND r.thread=watched.thread)').run(now-PUSH_RETENTION);
    try { this.db.exec('PRAGMA wal_checkpoint(TRUNCATE)'); } catch {
      try { this.db.exec('PRAGMA wal_checkpoint(PASSIVE)'); } catch {}
    }
  }
  close() { this.db.close(); }
}
